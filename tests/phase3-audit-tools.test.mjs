import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { ReviewApi } from '../packages/dsh-plugin/dist/host/api.js';
import { openAuditStageChannel } from '../packages/dsh-plugin/dist/host/audit-stage-channel.js';
import { AuditStopUnknown } from '../packages/dsh-plugin/dist/host/audit-stage-runner.js';
import { AuditStageSession } from '../packages/dsh-plugin/dist/host/audit-stages.js';
import { parseReviewMarkdown } from '../packages/dsh-plugin/dist/host/frontmatter.js';
import { assertAppendOnlyHistory } from '../packages/dsh-plugin/dist/host/history-guard.js';
import { quickReviewInvariants } from '../packages/dsh-plugin/dist/host/invariants.js';
import { finalizeIssueAudit } from '../packages/dsh-plugin/dist/host/issue-finalize.js';
import { buildIssuePublication } from '../packages/dsh-plugin/dist/host/issue-publication.js';
import { applyIssueDecision } from '../packages/dsh-plugin/dist/host/issue-review.js';
import { DEFAULT_SETTINGS } from '../packages/dsh-plugin/dist/host/settings.js';
import { GitHeadCandidateSource } from '../packages/dsh-plugin/dist/host/shared-facts.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import { createVcs } from '../packages/dsh-plugin/dist/host/vcs.js';
import { createGitFixture, runCommand, testConcurrency } from './helpers.mjs';
import { patchFixture, reviewFixture, sha256Hex } from './fixtures/contract.mjs';

async function seedRepo(t) {
    const root = await createGitFixture();
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
    await mkdir(path.join(root, '.ai-review'), { recursive: true });
    await mkdir(path.join(root, 'lib'), { recursive: true });
    await writeFile(path.join(root, 'lib', 'other.js'), 'export const other = 1;\n', 'utf8');
    await writeFile(
        path.join(root, '.ai-review', 'reviewers.yml'),
        'default_owner: tester\nrejection_memory_days: 30\n',
        'utf8',
    );
    runCommand('git', ['add', '-A'], root);
    runCommand('git', ['commit', '-qm', 'seed'], root);
    const base = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
    return { root, base };
}

async function writeSharedIssue(root, slug, reviewOverrides = {}, month = '2026-11') {
    const dir = path.join(root, '.ai-review', month, slug);
    await mkdir(dir, { recursive: true });
    const patchText = reviewOverrides.patchText ?? patchFixture();
    if (reviewOverrides.issueKind !== 'confirm' && reviewOverrides.issueKind !== 'deferred') {
        await writeFile(path.join(dir, '001.patch'), patchText, 'utf8');
    }
    await writeFile(
        path.join(dir, 'review.md'),
        reviewFixture(slug, {
            ...reviewOverrides,
            patchText,
            ...(reviewOverrides.issueKind === 'confirm' || reviewOverrides.issueKind === 'deferred'
                ? { patches: '[]', options: '[]', commitMessage: 'null' }
                : {}),
        }),
        'utf8',
    );
    runCommand('git', ['add', '.ai-review'], root);
    runCommand('git', ['commit', '-qm', `add ${slug}`], root);
    return `${month}/${slug}`;
}

describe('Phase 3 审查阶段工具并发回归', { concurrency: testConcurrency(4) }, () => {
    test('Phase 3 (AC-MEMORY-01): queryAuditHistory 跨目录 scopeOverlaps、分页、紧凑/全文投影、lastRejection 与发布双重硬门禁', async (t) => {
        const { root, base } = await seedRepo(t);
        const recentRej = new Date(Date.now() - 2 * 86_400_000).toISOString();
        const oldRej = new Date(Date.now() - 45 * 86_400_000).toISOString();

        // 1) 跨目录 rejected 问题（target_files 同时涉及 src/math.js 与 lib/other.js，在窗口内）
        await writeSharedIssue(root, 'cross-dir-rej', {
            findingId: 'cross-dir-rej',
            module: 'math',
            title: 'math: 减法保留现状',
            commitMessage: 'math: 减法保留现状',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js", "lib/other.js"]',
            status: 'rejected',
            updatedAt: recentRej,
            rejection: `\n  rejected_by: alice\n  rejected_at: "${recentRej}"\n  reason: "${'A'.repeat(300)}"\n  category: intentional_design\n  related_symbols: [add]`,
        });

        // 2) 超过 30 天且经 resume_review 恢复的 pending 问题（历史 accept_as_is 仍须出现在 hasRejectionHistory=true，active=false, inBlockingWindow=false）
        await writeSharedIssue(root, 'resumed-old-rej', {
            findingId: 'resumed-old-rej',
            module: 'math',
            title: 'math: 旧拒恢复项',
            commitMessage: 'math: 旧拒恢复项',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'open',
            updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
            decisions: [
                '',
                '  - action: accept_as_is',
                '    actor: bob',
                `    at: "${oldRej}"`,
                '    reason: "45天前曾忽略"',
                '    category: out_of_scope',
                '    related_symbols: [sub]',
                '  - action: resume_review',
                '    actor: bob',
                `    at: "${new Date(Date.now() - 86_400_000).toISOString()}"`,
                '    reason: "重新审视"',
            ].join('\n'),
        });

        const store = new ReviewStore(root);
        const vcs = createVcs('git', root);
        const source = await GitHeadCandidateSource.create(root);
        let scanListCalls = 0;
        const origListShared = store.listSharedCandidates.bind(store);
        store.listSharedCandidates = async (...args) => {
            scanListCalls += 1;
            return origListShared(...args);
        };

        const session = new AuditStageSession({
            auditId: '20261127-100000-src',
            root,
            scope: 'src',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store,
            source,
            stageExecutors: ['codex'],
            executor: async ({ stage }) => {
                if (stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'codex',
                        output: {
                            leads: [
                                {
                                    leadId: 'dup-lead',
                                    entry: 'add',
                                    path: 'src/math.js',
                                    line: 1,
                                    precondition: 'call',
                                    expected: '+',
                                    impact: 'wrong',
                                },
                            ],
                            coverage: ['src'],
                            limits: [],
                        },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        verdict: 'confirmed',
                        reason: '确认复现',
                        evidence: [
                            {
                                path: 'src/math.js',
                                line: 1,
                                excerpt: 'export const add',
                                reason: '源码证据',
                            },
                        ],
                    },
                };
            },
        });

        // 提示词仅含紧凑计数摘要，严禁预注入拒绝理由文本
        const prompt = await session.buildOrchestratorPrompt('headless');
        assert.doesNotMatch(prompt, /45天前曾忽略/);
        assert.doesNotMatch(prompt, /AAAAAAAAAA/);
        assert.match(prompt, /"rejected": 1/);
        assert.match(prompt, /"blockingRejections": 1/);
        assert.match(prompt, /"windowDays": 30/);

        await session.runStage(
            'scan',
            'codex',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        await session.runStage(
            'verify',
            'codex',
            {
                subjectId: 'dup-lead',
                scenario: 'check',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );

        // 硬门禁 1：存在历史记录但从未调用 queryAuditHistory -> 拒绝发布（可重试）
        await assert.rejects(
            session.publish(
                { findings: [], coverage: ['src'], requirements: [], history: [] },
                new AbortController().signal,
            ),
            /queryAuditHistory/,
        );

        // 查询历史：scope='src' 经 scopeOverlaps 命中跨目录项，且会话内缓存共享快照（listSharedCandidates 仅调 1 次）
        const env = await session.queryHistory({
            hasRejectionHistory: true,
            module: 'math',
            pathPrefix: 'src',
        });
        assert.equal(env.total, 2);
        assert.equal(env.windowDays, 30);
        const crossItem = env.items.find((i) => i.findingId === 'cross-dir-rej');
        const resumedItem = env.items.find((i) => i.findingId === 'resumed-old-rej');
        assert.ok(crossItem && resumedItem);
        assert.equal(crossItem.repairPlan, undefined, '列表视图不返回长篇 repairPlan');
        assert.ok(
            crossItem.lastRejection.reason.length <= 240 &&
                crossItem.lastRejection.reason.endsWith('…'),
        );
        assert.equal(crossItem.lastRejection.inBlockingWindow, true);
        assert.equal(crossItem.lastRejection.active, true);
        assert.equal(resumedItem.lastRejection.inBlockingWindow, false);
        assert.equal(resumedItem.lastRejection.active, false);
        assert.deepEqual(resumedItem.lastRejection.relatedSymbols, ['sub']);

        // 单查 findingId 返回全文（不截断），且 pathPrefix="." 按全仓哨兵处理不误过滤
        const detailEnv = await session.queryHistory({ findingId: 'cross-dir-rej' });
        assert.equal(detailEnv.total, 1);
        assert.equal(detailEnv.items[0].lastRejection.reason.length, 300);
        assert.equal(typeof detailEnv.items[0].repairPlan, 'string');
        const dotPrefixEnv = await session.queryHistory({
            pathPrefix: '.',
            hasRejectionHistory: true,
        });
        assert.equal(dotPrefixEnv.total, 2, 'pathPrefix="." 应按全仓哨兵放行所有范围内记录');
        assert.equal(scanListCalls, 1, '会话内多次查询必须复用缓存的共享快照');

        // 硬门禁 2：新建纯文字 confirm 问题命中窗口内同指纹拒绝记录（与 cross-dir-rej 相同 module/targetFiles/auditType/title）
        // 先添加单文件窗口内拒绝项以确保指纹完全匹配
        await writeSharedIssue(root, 'single-file-rej', {
            findingId: 'single-file-rej',
            module: 'math',
            title: 'math: 单文件已拒缺陷',
            commitMessage: 'math: 单文件已拒缺陷',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'rejected',
            updatedAt: recentRej,
            rejection: `\n  rejected_by: alice\n  rejected_at: "${recentRej}"\n  reason: "有意设计"\n  category: intentional_design`,
        });
        const source2 = await GitHeadCandidateSource.create(root);
        const session2 = new AuditStageSession({
            auditId: '20261127-100100-src',
            root,
            scope: 'src',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source2,
            stageExecutors: [],
            executor: async ({ stage }) =>
                stage === 'scan'
                    ? {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: {
                              leads: [
                                  {
                                      leadId: 'l1',
                                      entry: 'add',
                                      path: 'src/math.js',
                                      line: 1,
                                      precondition: 'c',
                                      expected: 'e',
                                      impact: 'i',
                                  },
                              ],
                              coverage: [],
                              limits: [],
                          },
                      }
                    : {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: {
                              verdict: 'confirmed',
                              reason: '存在',
                              evidence: [
                                  {
                                      path: 'src/math.js',
                                      line: 1,
                                      excerpt: 'export const add',
                                      reason: '行1',
                                  },
                              ],
                          },
                      },
        });
        await session2.queryHistory({ hasRejectionHistory: true });
        await session2.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        await session2.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'l1',
                scenario: 's',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );

        await assert.rejects(
            session2.publish(
                {
                    findings: [
                        {
                            subjectId: 'l1',
                            findingId: 'brand-new-dup',
                            module: 'math',
                            auditType: 'bugfix',
                            title: 'math: 单文件已拒缺陷',
                            priority: 'P2',
                            kind: 'confirm',
                            repairPlan: '文字方案',
                        },
                    ],
                    coverage: ['src'],
                    requirements: [],
                    history: [],
                },
                new AbortController().signal,
            ),
            /single-file-rej.*有意设计/,
        );

        // 调用完 queryAuditHistory 后空发现发布可重试成功
        const okPub = await session.publish(
            { findings: [], coverage: ['src'], requirements: [], history: [] },
            new AbortController().signal,
        );
        assert.equal(okPub.ok, true);
    });

    test('Phase 3 (SPEC §4.1 / I6 / I14): rejected 新证据冻结指纹与原方案、退役 option_id 拦截与 humanDecisions 扩展键保留', async (t) => {
        const { root, base } = await seedRepo(t);
        const rejAt = '2026-11-20T10:00:00Z';
        const rejId = await writeSharedIssue(root, 'frozen-rej', {
            findingId: 'frozen-rej',
            module: 'net',
            title: 'net: 原始拒绝标题',
            commitMessage: 'net: 原始拒绝标题',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'rejected',
            updatedAt: rejAt,
            decisions: `\n  - action: accept_as_is\n    actor: alice\n    at: "${rejAt}"\n    reason: "当时按设计保留"\n    category: intentional_design`,
            rejection: `\n  rejected_by: alice\n  rejected_at: "${rejAt}"\n  reason: "当时按设计保留"\n  category: intentional_design`,
        });

        const store = new ReviewStore(root);
        const source = await GitHeadCandidateSource.create(root);
        const { candidates } = await store.listSharedCandidates(source);
        const existingRej = candidates.find((c) => c.id === rejId);
        assert.ok(existingRej);

        const built = await buildIssuePublication(root, {
            auditId: '20261127-110000-repo',
            baseRevision: base,
            scope: '.',
            trigger: 'manual',
            previousAudit: null,
            reviewers: {
                defaultOwner: 'tester',
                staleDays: 14,
                rejectionMemoryDays: 30,
                shadowGit: {
                    includePaths: [],
                    excludePaths: [],
                    maxFileBytes: 1024,
                    maxTotalFiles: 100,
                    maxTotalBytes: 10240,
                },
                rules: [],
                exists: true,
                valid: true,
                errors: [],
            },
            existingByFindingId: new Map([['frozen-rej', existingRej]]),
            existingDirIds: new Set([rejId]),
            source,
            findings: [
                {
                    findingId: 'frozen-rej',
                    title: 'core: 试图篡改标题与模块',
                    module: 'core',
                    auditType: 'shrink',
                    issueKind: 'confirm',
                    dependsOn: null,
                    priority: 'P0',
                    reason: '发现新触发路径',
                    problemSummary: '新摘要',
                    rootCause: '新根因',
                    repairPlan: '新方案',
                    tags: ['newtag'],
                    evidence: [
                        {
                            path: 'lib/other.js',
                            line: 1,
                            excerpt: 'export const other',
                            reason: '新文件证据',
                        },
                    ],
                    proposals: [],
                },
            ],
            reviewedExternal: [],
            coverageLines: ['全仓'],
            requirementLines: [],
            historyLines: [],
        });

        const parsed = parseReviewMarkdown(built.candidates[0].review);
        assert.equal(parsed.meta.status, 'rejected', 'rejected 问题不得自动转回 pending');
        assert.equal(parsed.meta.title, 'net: 原始拒绝标题', '指纹字段 title 必须冻结');
        assert.equal(parsed.meta.module, 'net', '指纹字段 module 必须冻结');
        assert.equal(parsed.meta.auditType, 'bugfix', '指纹字段 audit_type 必须冻结');
        assert.deepEqual(
            parsed.meta.targetFiles,
            ['src/math.js'],
            '指纹字段 target_files 必须冻结',
        );
        assert.equal(parsed.meta.options.length, existingRej.meta.options.length);
        assert.equal(parsed.meta.patches.length, existingRej.meta.patches.length);
        assert.equal(parsed.meta.observations.length, existingRej.meta.observations.length + 1);
        assert.match(parsed.body, /当时按设计保留/);

        // P1-2 回归：rejected 冻结期间追加跨文件证据（lib/other.js 不在 target_files 中）后，人工执行 resume_review 恢复审核不得损坏为 broken！
        const resumedMeta = applyIssueDecision(
            parsed.meta,
            { action: 'resume_review', reason: '新证据成立，恢复审核' },
            'tester',
        );
        assert.equal(resumedMeta.status, 'open');
        assert.equal(resumedMeta.rejection, null);
        const [rejMonth, rejSlug] = rejId.split('/');
        assert.deepEqual(
            quickReviewInvariants({ id: rejId, month: rejMonth, slug: rejSlug, meta: resumedMeta }),
            [],
            'resume_review 恢复后冻结期追加的跨文件观察必须持续豁免 I5 覆盖校验，绝不损坏为 broken',
        );

        // I14 回归：跨轮更新既有问题时，同 id 的 humanDecisions 必须保留嵌套未知扩展键 extra
        const extraId = await writeSharedIssue(root, 'hd-extra-keep', {
            findingId: 'hd-extra-keep',
            module: 'math',
            title: 'math: 判断项扩展键保真',
            commitMessage: 'math: 判断项扩展键保真',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'open',
            humanDecisions: '\n  - id: h1\n    question: "原问题"\n    custom_vendor_key: keep-me',
        });
        const sourceAfterExtra = await GitHeadCandidateSource.create(root);
        const { candidates: allAfterExtra } = await store.listSharedCandidates(sourceAfterExtra);
        const existingExtra = allAfterExtra.find((c) => c.id === extraId);
        assert.ok(existingExtra);
        const builtExtra = await buildIssuePublication(root, {
            auditId: '20261127-110500-repo',
            baseRevision: base,
            scope: '.',
            trigger: 'manual',
            previousAudit: null,
            reviewers: {
                defaultOwner: 'tester',
                staleDays: 14,
                rejectionMemoryDays: 30,
                shadowGit: {
                    includePaths: [],
                    excludePaths: [],
                    maxFileBytes: 1024,
                    maxTotalFiles: 100,
                    maxTotalBytes: 10240,
                },
                rules: [],
                exists: true,
                valid: true,
                errors: [],
            },
            existingByFindingId: new Map([['hd-extra-keep', existingExtra]]),
            existingDirIds: new Set([extraId]),
            source: sourceAfterExtra,
            findings: [
                {
                    findingId: 'hd-extra-keep',
                    title: 'math: 判断项扩展键保真',
                    module: 'math',
                    auditType: 'bugfix',
                    issueKind: 'repair',
                    dependsOn: null,
                    priority: 'P2',
                    reason: '更新补丁',
                    problemSummary: '摘要',
                    rootCause: '根因',
                    repairPlan: '方案',
                    tags: [],
                    evidence: [
                        {
                            path: 'src/math.js',
                            line: 1,
                            excerpt: 'export const add',
                            reason: '行1',
                        },
                    ],
                    proposals: [
                        {
                            optionId: 'opt-a',
                            title: '方案A更新',
                            tradeoff: '折中',
                            confidence: 0.9,
                            auditType: 'bugfix',
                            gateChecks: ['node --version'],
                            humanDecisions: [{ id: 'h1', question: '更新后的问题' }],
                            patchText: patchFixture(),
                            patchBytes: Buffer.from(patchFixture(), 'utf8'),
                            summary: '补丁',
                        },
                    ],
                },
            ],
            reviewedExternal: [],
            coverageLines: ['全仓'],
            requirementLines: [],
            historyLines: [],
        });
        const parsedExtra = parseReviewMarkdown(builtExtra.candidates[0].review);
        assert.equal(parsedExtra.meta.humanDecisions[0]?.extra?.custom_vendor_key, 'keep-me');

        // history-guard 在 audit 模式下拦截篡改 rejected 冻结字段与复用已退役 option_id
        const tamperedRej = { ...parsed.meta, title: 'net: 篡改标题' };
        assert.ok(
            assertAppendOnlyHistory(existingRej.meta, tamperedRej, { mode: 'audit' }).some((e) =>
                e.includes('指纹字段'),
            ),
        );

        const approvedMeta = {
            ...existingRej.meta,
            status: 'closed',
            resolution: 'approved',
            rejection: null,
            approval: {
                optionId: 'opt-a',
                patchId: 1,
                recordRevision: 1,
                patchSha256: existingRej.meta.patches[0].sha256,
                repairAttemptId: 1,
                approvedBy: 'tester',
                approvedAt: rejAt,
                baseRevision: base,
                gateChecks: ['node --version'],
                gateResults: [{ command: 'node --version', exitCode: 0, durationMs: 1 }],
            },
            patches: [
                ...existingRej.meta.patches,
                {
                    id: 2,
                    patch: '002.patch',
                    optionId: 'opt-b',
                    baseRevision: base,
                    author: 'ai',
                    sha256: existingRej.meta.patches[0].sha256,
                },
            ],
        };
        const reusedRetired = {
            ...approvedMeta,
            status: 'open',
            resolution: null,
            recordRevision: 2,
            updatedAt: '2026-11-27T11:00:00Z',
            approval: null,
            approvalHistory: [approvedMeta.approval],
            options: [
                {
                    id: 'opt-b',
                    title: '复用旧备选',
                    tradeoff: 't',
                    confidence: 0.9,
                    currentPatch: 2,
                    gateChecks: ['node --version'],
                },
            ],
        };
        assert.ok(
            assertAppendOnlyHistory(approvedMeta, reusedRetired, { mode: 'audit' }).some((e) =>
                e.includes('退役'),
            ),
        );
    });

    test('Phase 3 (I4 / I15 / I20): 仅本轮新补丁跑预检、仅本轮观察验 scope、无 seal 验原文、awaiting_verification 直接 verify', async (t) => {
        const { root, base } = await seedRepo(t);
        const vcs = createVcs('git', root);

        // 1) 创建 awaiting_verification 历史问题，直接派发 verify（无需 scan 伪造 lead）并验证 publish 要求独立 verify
        const awaitId = await writeSharedIssue(root, 'ext-done-item', {
            findingId: 'ext-done-item',
            module: 'math',
            title: 'math: 外部已修复待核验',
            commitMessage: 'math: 外部已修复待核验',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js", "lib/other.js"]',
            status: 'human_takeover',
            verification: 'awaiting',
            decisions:
                '\n  - action: external_completed\n    actor: tester\n    at: "2026-11-20T01:00:00Z"\n    reason: "外部已修复"',
            observations: [
                '',
                '  - audit_id: 20261120-000000-repo',
                `    base_revision: "${base}"`,
                '    at: "2026-11-20T00:00:00Z"',
                '    verdict: confirmed',
                '    reason: "初审发现"',
                '    evidence:',
                '      - path: lib/other.js',
                '        line: 1',
                '        excerpt: "export const other"',
                '        reason: "历史跨目录观察"',
            ].join('\n'),
        });

        // 推进业务文件使历史 001.patch 不再能在当前 HEAD 应用（验证 I4 不阻断未变更历史补丁）
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a + b;\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'external fix landed'], root);
        const newBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();

        const source = await GitHeadCandidateSource.create(root);
        const session = new AuditStageSession({
            auditId: '20261127-120000-src',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source,
            stageExecutors: [],
            executor: async ({ stage }) =>
                stage === 'scan'
                    ? {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: { leads: [], coverage: ['src'], limits: [] },
                      }
                    : {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: {
                              verdict: 'resolved',
                              reason: '当前基线已改为加法',
                              evidence: [
                                  {
                                      path: 'src/math.js',
                                      line: 1,
                                      excerpt: 'a + b',
                                      reason: '已修复',
                                  },
                              ],
                          },
                      },
        });

        await session.queryHistory({ status: 'human_takeover', verification: 'awaiting' });
        await session.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        // 未经 verify 直接声明 resolved 必须被拒绝
        await assert.rejects(
            session.publish(
                {
                    findings: [],
                    coverage: ['src'],
                    requirements: [],
                    history: [],
                    reviewedFindings: [
                        { findingId: 'ext-done-item', status: 'resolved', reason: '凭空声称已修' },
                    ],
                },
                new AbortController().signal,
            ),
            /独立 verify/,
        );

        // 直接对 awaiting_verification 派发 verify 成功
        const verified = await session.runStage(
            'verify',
            'codex',
            {
                subjectId: 'ext-done-item',
                scenario: 'check_fixed',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        assert.equal(verified.ok, true);
        assert.equal(verified.verdict, 'resolved');
        assert.equal(
            verified.executorUsed,
            'dsh-subagent',
            'stageExecutors=[] 必须强制禁用外部 codex 改用 dsh-subagent',
        );

        const pub = await session.publish(
            {
                findings: [],
                coverage: ['src'],
                requirements: [],
                history: ['已核验 ext-done-item'],
                reviewedFindings: [
                    {
                        findingId: 'ext-done-item',
                        status: 'resolved',
                        reason: '独立复核确认已修复',
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(pub.ok, true);

        // finalizeIssueAudit：旧观察路径在 lib/other.js（超出 scope='src'），但本轮观察路径在 src/math.js（落在 scope='src'），且旧补丁未变更不重跑 checkPatch -> 必须成功 COMMITTED！
        const finalized = await finalizeIssueAudit(
            { store: new ReviewStore(root), vcs, candidateSource: source },
            {
                auditId: '20261127-120000-src',
                baseRevision: newBase,
                targetPath: 'src',
                trigger: 'manual',
                beforeIds: new Set([awaitId]),
                publishedIssueIds: [awaitId],
                runError: null,
            },
        );
        assert.equal(finalized.status, 'COMMITTED', JSON.stringify(finalized));
        const afterReview = parseReviewMarkdown(
            await readFile(path.join(root, '.ai-review', awaitId, 'review.md'), 'utf8'),
        );
        assert.equal(afterReview.meta.status, 'closed');
        assert.equal(afterReview.meta.resolution, 'external_verified');
    });

    test('Phase 3 (AC-RUNNER-01 / AC-API-01): AuditStopUnknown 不清 stageProcessActive、auditSessionTools=false 返回 412、废止 /fix-session 返回 404 与 local 拒绝 Mode B', async (t) => {
        const { root, base } = await seedRepo(t);
        const vcs = createVcs('git', root);
        const store = new ReviewStore(root);

        // 1) AuditStopUnknown 期间不还原工作区且不清除 stageProcessActive
        const states = [];
        const session = new AuditStageSession({
            auditId: '20261127-130000-repo',
            root,
            scope: '.',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store,
            stageExecutors: [],
            onStageStateChange: async (active) => {
                states.push(active);
            },
            executor: async () => {
                await writeFile(path.join(root, 'rogue-temp.txt'), 'still writing\n', 'utf8');
                throw new AuditStopUnknown('模拟后代进程未确认停止');
            },
        });
        await assert.rejects(
            session.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        assert.deepEqual(states, [true], 'AuditStopUnknown 时不得清除 stageProcessActive');
        assert.ok(session.getStopUnknownReason(), 'AuditStopUnknown 必须记录会话级粘滞状态');
        // P1-1 回归：后续 runStage 与 publish 必须全部被粘滞 AuditStopUnknown 阻断，绝不允许下一阶段抹除 stageProcessActive
        await assert.rejects(
            session.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['.'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        await assert.rejects(
            session.publish(
                { findings: [], coverage: [], requirements: [], history: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        assert.deepEqual(states, [true], '后续拦截不得清除 stageProcessActive');
        assert.equal(
            await readFile(path.join(root, 'rogue-temp.txt'), 'utf8'),
            'still writing\n',
            '进程未停时严禁还原工作区',
        );
        await rm(path.join(root, 'rogue-temp.txt'), { force: true });

        // 2) auditSessionTools: false -> POST /audit/session 返回 412 not_configured
        const statePath = path.join(
            await mkdtemp(path.join(os.tmpdir(), 'dcr-phase3-state-')),
            'state.json',
        );
        t.after(() => rm(path.dirname(statePath), { recursive: true, force: true }));
        const apiNoTools = new ReviewApi({
            settings: { ...DEFAULT_SETTINGS, repoRoot: root, owner: 'tester', vcsType: 'git' },
            saveSettings: async (s) => s,
            statePath,
            auditSessionTools: false,
            createAuditSession: async () => ({ sessionId: 's1' }),
            createFixSession: async () => ({ sessionId: 'f1' }),
        });
        await apiNoTools.init();
        const noToolsRes = await apiNoTools.invoke({
            method: 'POST',
            path: '/audit/session',
            body: { targetPath: '.', note: '' },
        });
        assert.equal(noToolsRes.status, 412);

        // 3) 废止的 /fix-session 端点返回 404
        const cid = await writeSharedIssue(root, 'fix-failclosed', {
            findingId: 'fix-failclosed',
            baseRevision: JSON.stringify(base),
            comments:
                '\n  - id: c1\n    revision: 1\n    file: ""\n    line: 0\n    author: tester\n    content: 需修订\n    status: unresolved',
        });
        const detail = (
            await apiNoTools.invoke({ method: 'GET', path: '/candidate', query: { id: cid } })
        ).body.candidate.meta;
        // 3) 废止的 /fix-session 端点返回 404
        const startFix = await apiNoTools.invoke({
            method: 'POST',
            path: '/fix-session',
            body: {
                id: cid,
                expectedRevision: detail.recordRevision,
                expectedOwner: detail.owner,
                expectedUpdatedAt: detail.updatedAt,
                optionId: 'opt-a',
                patchId: 1,
            },
        });
        assert.equal(startFix.status, 404);

        // 4) 本地未提交修改的候选（detail.local === true）必须被 Mode B 入口拒绝（409）
        const cleanStateDir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase3-state2-'));
        t.after(() => rm(cleanStateDir, { recursive: true, force: true }));
        const apiClean = new ReviewApi({
            settings: { ...DEFAULT_SETTINGS, repoRoot: root, owner: 'tester', vcsType: 'git' },
            saveSettings: async (s) => s,
            statePath: path.join(cleanStateDir, 'state.json'),
        });
        await apiClean.init();
        await writeFile(
            path.join(root, '.ai-review', cid, 'review.md'),
            (await readFile(path.join(root, '.ai-review', cid, 'review.md'), 'utf8')) +
                '\n<!-- local dirty -->\n',
            'utf8',
        );
        const localFix = await apiClean.invoke({
            method: 'POST',
            path: '/ai-fix',
            body: {
                id: cid,
                expectedRevision: detail.recordRevision,
                expectedOwner: detail.owner,
                expectedUpdatedAt: detail.updatedAt,
                optionId: 'opt-a',
                patchId: 1,
            },
        });
        assert.equal(localFix.status, 409);
        assert.match(localFix.body.error.message, /local/);
    });

    test('R01 回归 (I18 / SPEC §5.6): AuditStageSession 严格串行化并发 runStage 与 publish，并保持 queryHistory 只读并发可用', async (t) => {
        const { root, base } = await seedRepo(t);
        const vcs = createVcs('git', root);
        const store = new ReviewStore(root);
        const source = await GitHeadCandidateSource.create(root);

        const states = [];
        let releaseFirstScan;
        let firstScanStarted;
        const firstScanEntered = new Promise((resolve) => {
            firstScanStarted = resolve;
        });
        let releaseVerify;
        let verifyStarted;
        const verifyEntered = new Promise((resolve) => {
            verifyStarted = resolve;
        });
        let executorCalls = 0;

        const session = new AuditStageSession({
            auditId: '20261130-100000-r01',
            root,
            scope: '.',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store,
            source,
            stageExecutors: [],
            onStageStateChange: async (active) => {
                states.push(active);
            },
            executor: async ({ stage, cwd }) => {
                executorCalls += 1;
                if (stage === 'scan') {
                    await writeFile(
                        path.join(cwd, 'src', 'math.js'),
                        'export const add = (a, b) => a * b;\n',
                        'utf8',
                    );
                    firstScanStarted();
                    await new Promise((resolve) => {
                        releaseFirstScan = resolve;
                    });
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            leads: [
                                {
                                    leadId: 'l-r01',
                                    entry: 'add',
                                    path: 'src/math.js',
                                    line: 1,
                                    precondition: 'call',
                                    expected: '+',
                                    impact: 'wrong',
                                },
                            ],
                            coverage: ['src'],
                            limits: [],
                        },
                    };
                }
                await writeFile(
                    path.join(cwd, 'src', 'math.js'),
                    'export const add = (a, b) => 42;\n',
                    'utf8',
                );
                verifyStarted();
                await new Promise((resolve) => {
                    releaseVerify = resolve;
                });
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        verdict: 'confirmed',
                        reason: '复核确认',
                        evidence: [
                            {
                                path: 'src/math.js',
                                line: 1,
                                excerpt: 'export const add',
                                reason: '源码行',
                            },
                        ],
                    },
                };
            },
        });

        // 1) 并发调用两次 runStage：第二次立即被拒，不还原正在运行的第一次工作区，也不提前清除 stageProcessActive
        const firstScanPromise = session.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        await firstScanEntered;
        assert.deepEqual(states, [true]);

        await assert.rejects(
            session.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            /串行/,
        );
        assert.equal(executorCalls, 1, '被拒绝的并发 runStage 不得启动第二个执行器');
        assert.deepEqual(states, [true], '被拒绝的并发 runStage 不得提前清除 stageProcessActive');
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (a, b) => a * b;\n',
            '被拒绝的并发 runStage 不得提前还原运行中的工作区',
        );

        // 只读 queryHistory 在阶段运行期间仍可并发调用
        const histDuringStage = await session.queryHistory();
        assert.equal(histDuringStage.total, 0);

        releaseFirstScan();
        const scanRes = await firstScanPromise;
        assert.equal(scanRes.ok, true);
        assert.deepEqual(states, [true, false]);
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (a, b) => a - b;\n',
        );

        // 2) 已有 scan 结果后，verify 运行期间并发调用 publish 必须被拦截；待 verify 完成还原后再 publish 成功
        const verifyPromise = session.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'l-r01',
                scenario: 'check',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        await verifyEntered;
        assert.deepEqual(states, [true, false, true]);

        await assert.rejects(
            session.publish(
                { findings: [], coverage: ['src'], requirements: [], history: [] },
                new AbortController().signal,
            ),
            /串行/,
        );
        assert.deepEqual(
            states,
            [true, false, true],
            '被拒绝的并发 publish 不得改变 stageProcessActive',
        );
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (a, b) => 42;\n',
            '被拒绝的并发 publish 不得提前还原 verify 阶段工作区',
        );

        releaseVerify();
        const verifyRes = await verifyPromise;
        assert.equal(verifyRes.ok, true);
        assert.deepEqual(states, [true, false, true, false]);
        assert.equal(
            await readFile(path.join(root, 'src', 'math.js'), 'utf8'),
            'export const add = (a, b) => a - b;\n',
        );

        const pubRes = await session.publish(
            { findings: [], coverage: ['src'], requirements: [], history: [] },
            new AbortController().signal,
        );
        assert.equal(pubRes.ok, true);

        // 3) 经真实 openAuditStageChannel 并发 POST 两次 runAuditStage：HTTP 层同样严格串行拒绝并发请求
        let releaseHttpScan;
        let httpScanStarted;
        const httpScanEntered = new Promise((resolve) => {
            httpScanStarted = resolve;
        });
        let httpExecCalls = 0;
        const httpSession = new AuditStageSession({
            auditId: '20261130-100100-r01-http',
            root,
            scope: '.',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store,
            source,
            stageExecutors: [],
            executor: async () => {
                httpExecCalls += 1;
                httpScanStarted();
                await new Promise((resolve) => {
                    releaseHttpScan = resolve;
                });
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: { leads: [], coverage: ['src'], limits: [] },
                };
            },
        });
        const channel = await openAuditStageChannel(async (input, reqSignal) => {
            if (input.operation === 'runAuditStage') {
                return httpSession.runStage(
                    input.stage,
                    input.runner ?? 'dsh-subagent',
                    input.task,
                    reqSignal,
                );
            }
            throw new Error(`unsupported ${String(input.operation)}`);
        });
        t.after(() => channel.close());

        const postStage = () =>
            fetch(channel.url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${channel.token}`,
                },
                body: JSON.stringify({
                    operation: 'runAuditStage',
                    stage: 'scan',
                    runner: 'dsh-subagent',
                    task: { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                }),
            });

        const firstHttpReq = postStage();
        await httpScanEntered;
        const secondHttpRes = await postStage();
        assert.equal(secondHttpRes.status, 409);
        const secondBody = await secondHttpRes.json();
        assert.match(secondBody.error, /串行/);
        assert.equal(httpExecCalls, 1);

        releaseHttpScan();
        const firstHttpRes = await firstHttpReq;
        assert.equal(firstHttpRes.status, 200);
        const firstBody = await firstHttpRes.json();
        assert.equal(firstBody.result.ok, true);

        // 4) P1-1 回归：publish 期间触发 AuditStopUnknown 时记录粘滞 stopUnknownReason，后续 runStage 与 publish 持续被粘滞阻断
        const pubStopSession = new AuditStageSession({
            auditId: '20261130-100200-r01-pub-stop',
            root,
            scope: '.',
            baseRevision: base,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store,
            source,
            stageExecutors: [],
            executor: async () => ({
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['src'], limits: [] },
            }),
            onSeal: async () => {
                throw new AuditStopUnknown('模拟 publish 阶段遇到未知停止态');
            },
        });
        await pubStopSession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        await assert.rejects(
            pubStopSession.publish(
                { findings: [], coverage: ['src'], requirements: [], history: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        assert.match(pubStopSession.getStopUnknownReason() ?? '', /未知停止态/);
        await assert.rejects(
            pubStopSession.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        await assert.rejects(
            pubStopSession.publish(
                { findings: [], coverage: ['src'], requirements: [], history: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
    });

    test('R10 回归 (SPEC §9.11 / AC-CENTRAL-SCHEDULE-06): 定时审查显式区分 trigger，强制先查历史与独立 verify 外部完成项再全仓 scan，且不误伤手动审查', async (t) => {
        const { root, base } = await seedRepo(t);
        const vcs = createVcs('git', root);
        const sha = sha256Hex(patchFixture());

        // 1) 造 3 类历史记录：awaiting_verification 外部完成项、到期 defer 开放项、已 approved 项（不应要求主动复查）
        const awaitId = await writeSharedIssue(root, 'sched-ext-awaiting', {
            findingId: 'sched-ext-awaiting',
            module: 'math',
            title: 'math: 定时待核验外部完成项',
            commitMessage: 'math: 定时待核验外部完成项',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'human_takeover',
            verification: 'awaiting',
            decisions: [
                '',
                '  - action: human_takeover',
                '    actor: alice',
                '    at: "2026-11-20T08:00:00Z"',
                '    reason: "外部接手"',
                '  - action: external_completed',
                '    actor: alice',
                '    at: "2026-11-21T08:00:00Z"',
                '    reason: "已手动修复"',
            ].join('\n'),
        });
        await writeSharedIssue(root, 'sched-due-defer', {
            findingId: 'sched-due-defer',
            module: 'math',
            title: 'math: 定时到期延期项',
            commitMessage: 'math: 定时到期延期项',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'open',
            pause: [
                '',
                '  actor: bob',
                '  at: "2026-11-10T08:00:00Z"',
                '  reason: "下周复核"',
                '  review_after: "2026-11-15"',
            ].join('\n'),
            decisions: [
                '',
                '  - action: defer',
                '    actor: bob',
                '    at: "2026-11-10T08:00:00Z"',
                '    reason: "下周复核"',
                '    review_after: "2026-11-15"',
            ].join('\n'),
        });
        await writeSharedIssue(root, 'sched-approved-closed', {
            findingId: 'sched-approved-closed',
            module: 'math',
            title: 'math: 已程序修复关闭项',
            commitMessage: 'math: 已程序修复关闭项',
            baseRevision: JSON.stringify(base),
            targetFiles: '["src/math.js"]',
            status: 'closed',
            resolution: 'approved',
            repairAttempts: `\n  - id: 1\n    option_id: opt-a\n    patch_id: 1\n    base_revision: ${JSON.stringify(base)}\n    actor: tester\n    at: "2026-11-12T08:00:00Z"\n    apply_mode: program_strict\n    result: applied\n    restored: false\n    evidence: "ok"`,
            approval: `\n  option_id: opt-a\n  patch_id: 1\n  record_revision: 1\n  repair_attempt_id: 1\n  base_revision: ${JSON.stringify(base)}\n  patch_sha256: "${sha}"\n  approved_by: tester\n  approved_at: "2026-11-12T08:00:00Z"\n  gate_checks: ["node --version"]\n  gate_results:\n    - command: "node --version"\n      exit_code: 0\n      duration_ms: 5\n  confirmed_decisions: []\n  waived_decisions: []`,
        });

        // 模拟外部修复已提交到业务代码
        await writeFile(
            path.join(root, 'src', 'math.js'),
            'export const add = (a, b) => a + b;\n',
            'utf8',
        );
        runCommand('git', ['add', 'src/math.js'], root);
        runCommand('git', ['commit', '-qm', 'external fix landed'], root);
        const newBase = runCommand('git', ['rev-parse', 'HEAD'], root).stdout.trim();
        const source = await GitHeadCandidateSource.create(root);

        const stageOrder = [];
        const scheduledSession = new AuditStageSession({
            auditId: '20261130-110000-sched',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source,
            stageExecutors: [],
            executor: async ({ stage }) => {
                stageOrder.push(stage);
                if (stage === 'verify') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: {
                            verdict: 'resolved',
                            reason: '当前基线 add 已改为 a + b',
                            evidence: [
                                {
                                    path: 'src/math.js',
                                    line: 1,
                                    excerpt: 'a + b',
                                    reason: '外部修复已落地',
                                },
                            ],
                        },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: { leads: [], coverage: ['src'], limits: [] },
                };
            },
        });

        // 1) buildOrchestratorPrompt 含 trigger: "scheduled" 与先历史后全仓指引
        const prompt = await scheduledSession.buildOrchestratorPrompt('headless');
        assert.match(prompt, /"trigger": "scheduled"/);
        assert.match(prompt, /先于全仓 `scan`/);
        assert.match(prompt, /"awaitingVerification": 1/);
        assert.match(prompt, /"duePaused": 1/);

        // 2) 未查历史直接 scan 被拒绝
        await assert.rejects(
            scheduledSession.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            /queryAuditHistory/,
        );
        assert.deepEqual(stageOrder, [], '未查历史前不得执行 scan 执行器');

        // 3) 查完历史但未先对 awaiting_verification 项执行独立 verify 直接 scan 被拒绝
        const histEnv = await scheduledSession.queryHistory();
        assert.equal(
            histEnv.items.some((i) => i.findingId === 'sched-approved-closed'),
            false,
            '默认历史查询不得包含已 approved 问题',
        );
        assert.equal(
            histEnv.items.some((i) => i.findingId === 'sched-ext-awaiting'),
            true,
        );
        await assert.rejects(
            scheduledSession.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            /sched-ext-awaiting/,
        );
        assert.deepEqual(stageOrder, [], '未独立 verify 待核验外部完成项前不得执行 scan 执行器');

        // 4) 先完成 awaiting_verification 的独立 verify，再 scan 成功
        const verified = await scheduledSession.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'sched-ext-awaiting',
                scenario: 'check_external_fix',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        assert.equal(verified.ok, true);
        assert.equal(verified.verdict, 'resolved');

        const scanRes = await scheduledSession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(scanRes.ok, true);
        assert.deepEqual(
            stageOrder,
            ['verify', 'scan'],
            '定时审查必须先 verify 外部完成项再执行全仓 scan',
        );

        // 5) publish 遗漏 reviewedFindings 或遗漏开放/到期 defer 的 history 交代时均被可重试拒绝
        await assert.rejects(
            scheduledSession.publish(
                {
                    findings: [],
                    coverage: ['src'],
                    requirements: [],
                    history: ['已复核 sched-due-defer'],
                },
                new AbortController().signal,
            ),
            /reviewedFindings.*sched-ext-awaiting/,
        );
        await assert.rejects(
            scheduledSession.publish(
                {
                    findings: [],
                    coverage: ['src'],
                    requirements: [],
                    history: [],
                    reviewedFindings: [
                        {
                            findingId: 'sched-ext-awaiting',
                            status: 'resolved',
                            reason: '已独立核验修复',
                        },
                    ],
                },
                new AbortController().signal,
            ),
            /history/,
        );

        // 6) 补齐 reviewedFindings 与 history 后发布与收尾成功，外部完成项关闭为 resolved
        const pubRes = await scheduledSession.publish(
            {
                findings: [],
                coverage: ['src'],
                requirements: [],
                history: ['已独立核验 sched-ext-awaiting 并复核到期延期项 sched-due-defer'],
                reviewedFindings: [
                    {
                        findingId: 'sched-ext-awaiting',
                        status: 'resolved',
                        reason: '独立 verify 确认已修复',
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(pubRes.ok, true);

        const finalized = await finalizeIssueAudit(
            { store: new ReviewStore(root), vcs, candidateSource: source },
            {
                auditId: '20261130-110000-sched',
                baseRevision: newBase,
                targetPath: 'src',
                trigger: 'scheduled',
                beforeIds: new Set([awaitId]),
                publishedIssueIds: [awaitId],
                runError: null,
            },
        );
        assert.equal(finalized.status, 'COMMITTED', JSON.stringify(finalized));
        const afterReview = parseReviewMarkdown(
            await readFile(path.join(root, '.ai-review', awaitId, 'review.md'), 'utf8'),
        );
        assert.equal(afterReview.meta.status, 'closed');
        assert.equal(afterReview.meta.resolution, 'external_verified');

        // 7) 回归不死锁：若某条 awaiting 项的独立 verify 执行器失败，仍计入已尝试不死锁 scan，且 publish 要求显式 unverified 附非空理由
        const failVerifyId = await writeSharedIssue(root, 'sched-ext-fail-verify', {
            findingId: 'sched-ext-fail-verify',
            module: 'math',
            title: 'math: 定时核验失败不死锁项',
            commitMessage: 'math: 定时核验失败不死锁项',
            baseRevision: JSON.stringify(newBase),
            targetFiles: '["src/math.js"]',
            status: 'human_takeover',
            verification: 'awaiting',
            decisions:
                '\n  - action: external_completed\n    actor: tester\n    at: "2026-11-21T08:00:00Z"\n    reason: "外部已修复"',
        });
        const source2 = await GitHeadCandidateSource.create(root);
        const nonDeadlockSession = new AuditStageSession({
            auditId: '20261130-110500-sched',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source2,
            stageExecutors: [],
            executor: async ({ stage }) =>
                stage === 'verify'
                    ? { ok: false, reason: 'failed', diagnostic: '模拟复核执行器短暂失败' }
                    : {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: { leads: [], coverage: ['src'], limits: [] },
                      },
        });
        await nonDeadlockSession.queryHistory();
        const failedVerify = await nonDeadlockSession.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'sched-ext-fail-verify',
                scenario: 'check_retry',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        assert.equal(failedVerify.ok, false);
        const scanAfterFailedVerify = await nonDeadlockSession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(
            scanAfterFailedVerify.ok,
            true,
            'verify 执行器失败后应计入已尝试，不得死锁 scan',
        );
        await assert.rejects(
            nonDeadlockSession.publish(
                {
                    findings: [],
                    coverage: ['src'],
                    requirements: [],
                    history: ['已复核到期延期项'],
                    reviewedFindings: [
                        { findingId: 'sched-ext-fail-verify', status: 'unverified', reason: '   ' },
                    ],
                },
                new AbortController().signal,
            ),
            /未核验理由/,
        );
        const pubUnverified = await nonDeadlockSession.publish(
            {
                findings: [],
                coverage: ['src'],
                requirements: [],
                history: ['已复核到期延期项，sched-ext-fail-verify 复核执行器失败'],
                reviewedFindings: [
                    {
                        findingId: 'sched-ext-fail-verify',
                        status: 'unverified',
                        reason: '独立 verify 执行器短暂失败，留待下轮复核',
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(pubUnverified.ok, true);
        const finalizedUnverified = await finalizeIssueAudit(
            { store: new ReviewStore(root), vcs, candidateSource: source2 },
            {
                auditId: '20261130-110500-sched',
                baseRevision: newBase,
                targetPath: 'src',
                trigger: 'scheduled',
                beforeIds: new Set([failVerifyId]),
                publishedIssueIds: [failVerifyId],
                runError: null,
            },
        );
        assert.equal(finalizedUnverified.status, 'COMMITTED', JSON.stringify(finalizedUnverified));
        const afterUnverified = parseReviewMarkdown(
            await readFile(path.join(root, '.ai-review', failVerifyId, 'review.md'), 'utf8'),
        );
        assert.equal(
            afterUnverified.meta.status,
            'human_takeover',
            'unverified 外部完成项须保持 human_takeover / awaiting',
        );
        assert.equal(afterUnverified.meta.verification, 'awaiting');

        // 8) 手动审查（trigger: 'manual'）不受定时审查前置顺序门禁误伤：仍可直接 scan 后再 verify 外部完成项
        const source3 = await GitHeadCandidateSource.create(root);
        const manualOrder = [];
        const manualSession = new AuditStageSession({
            auditId: '20261130-111000-manual',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source3,
            stageExecutors: [],
            executor: async ({ stage }) => {
                manualOrder.push(stage);
                if (stage === 'scan') {
                    return {
                        ok: true,
                        executorUsed: 'dsh-subagent',
                        output: { leads: [], coverage: ['src'], limits: [] },
                    };
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: {
                        verdict: 'resolved',
                        reason: '手动审查后置复核确认已修复',
                        evidence: [
                            { path: 'src/math.js', line: 1, excerpt: 'a + b', reason: '已修复' },
                        ],
                    },
                };
            },
        });
        const manualPrompt = await manualSession.buildOrchestratorPrompt('headless');
        assert.match(manualPrompt, /"trigger": "manual"/);
        const manualScan = await manualSession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(manualScan.ok, true);
        await manualSession.queryHistory();
        const manualVerify = await manualSession.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'sched-ext-fail-verify',
                scenario: 'manual_verify',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        assert.equal(manualVerify.ok, true);
        assert.deepEqual(manualOrder, ['scan', 'verify']);

        // 9) 定时审查在无待跟进历史项（范围 'lib' 无任何历史记录）时可直接正常进入 scan
        const emptyScheduledSession = new AuditStageSession({
            auditId: '20261130-111500-sched-empty',
            root,
            scope: 'lib',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source3,
            stageExecutors: [],
            executor: async () => ({
                ok: true,
                executorUsed: 'dsh-subagent',
                output: { leads: [], coverage: ['lib'], limits: [] },
            }),
        });
        const emptyScan = await emptyScheduledSession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['lib'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(emptyScan.ok, true);

        // 10) P1-1 回归：awaiting_verification 的 verify 抛出普通异常或返回 insufficient_evidence 均不死锁后续 scan 与 publish（unverified + 非空 reason）
        const throwVerifySession = new AuditStageSession({
            auditId: '20261130-112000-sched-throw',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source3,
            stageExecutors: [],
            executor: async ({ stage }) => {
                if (stage === 'verify') {
                    throw new Error('模拟独立复核执行器崩溃');
                }
                return {
                    ok: true,
                    executorUsed: 'dsh-subagent',
                    output: { leads: [], coverage: ['src'], limits: [] },
                };
            },
        });
        await throwVerifySession.queryHistory();
        await assert.rejects(
            throwVerifySession.runStage(
                'verify',
                'dsh-subagent',
                {
                    subjectId: 'sched-ext-fail-verify',
                    scenario: 'check_throw',
                    navigation: { path: 'src/math.js', line: 1 },
                    expectationIndexes: [],
                },
                new AbortController().signal,
            ),
            /模拟独立复核执行器崩溃/,
        );
        assert.equal(throwVerifySession.hasStageFailure(), true);
        const scanAfterThrow = await throwVerifySession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(scanAfterThrow.ok, true, 'verify 抛普通异常后应计入已尝试，不得死锁 scan');
        const pubAfterThrow = await throwVerifySession.publish(
            {
                findings: [],
                coverage: ['src'],
                requirements: [],
                history: ['已复核到期延期项，sched-ext-fail-verify 复核执行器异常退出'],
                reviewedFindings: [
                    {
                        findingId: 'sched-ext-fail-verify',
                        status: 'unverified',
                        reason: '复核执行器异常崩溃，留待下轮核验',
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(pubAfterThrow.ok, true);
        // 清理未提交的暂存产物以便后续会话读取共享快照
        runCommand('git', ['checkout', '--', '.ai-review'], root);
        await rm(path.join(root, '.ai-review', 'audits', '20261130-112000-sched-throw'), {
            recursive: true,
            force: true,
        });

        const insuffVerifySession = new AuditStageSession({
            auditId: '20261130-112500-sched-insuff',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source3,
            stageExecutors: [],
            executor: async ({ stage }) =>
                stage === 'verify'
                    ? {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: {
                              verdict: 'insufficient_evidence',
                              reason: '无法定位外部改动上下文',
                              evidence: [],
                          },
                      }
                    : {
                          ok: true,
                          executorUsed: 'dsh-subagent',
                          output: { leads: [], coverage: ['src'], limits: [] },
                      },
        });
        await insuffVerifySession.queryHistory();
        const insuffRes = await insuffVerifySession.runStage(
            'verify',
            'dsh-subagent',
            {
                subjectId: 'sched-ext-fail-verify',
                scenario: 'check_insuff',
                navigation: { path: 'src/math.js', line: 1 },
                expectationIndexes: [],
            },
            new AbortController().signal,
        );
        assert.equal(insuffRes.ok, true);
        assert.equal(insuffRes.verdict, 'unverified');
        const scanAfterInsuff = await insuffVerifySession.runStage(
            'scan',
            'dsh-subagent',
            { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
            new AbortController().signal,
        );
        assert.equal(scanAfterInsuff.ok, true, 'verify 返回 insufficient_evidence 后不得死锁 scan');
        const pubAfterInsuff = await insuffVerifySession.publish(
            {
                findings: [],
                coverage: ['src'],
                requirements: [],
                history: ['已复核到期延期项，sched-ext-fail-verify 证据不足'],
                reviewedFindings: [
                    {
                        findingId: 'sched-ext-fail-verify',
                        status: 'unverified',
                        reason: '独立复核返回 insufficient_evidence，需人工补充上下文',
                    },
                ],
            },
            new AbortController().signal,
        );
        assert.equal(pubAfterInsuff.ok, true);
        runCommand('git', ['checkout', '--', '.ai-review'], root);
        await rm(path.join(root, '.ai-review', 'audits', '20261130-112500-sched-insuff'), {
            recursive: true,
            force: true,
        });

        // 11) P1-1 回归：awaiting_verification 的 verify 抛出 AuditStopUnknown 时保持粘滞阻断，scan 与 publish 均持续抛出 AuditStopUnknown
        const stopUnknownSession = new AuditStageSession({
            auditId: '20261130-113000-sched-stop-unknown',
            root,
            scope: 'src',
            baseRevision: newBase,
            trigger: 'scheduled',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs,
            store: new ReviewStore(root),
            source: source3,
            stageExecutors: [],
            executor: async () => {
                throw new AuditStopUnknown('模拟定时复核后代进程树未确认停止');
            },
        });
        await stopUnknownSession.queryHistory();
        await assert.rejects(
            stopUnknownSession.runStage(
                'verify',
                'dsh-subagent',
                {
                    subjectId: 'sched-ext-fail-verify',
                    scenario: 'check_stop_unknown',
                    navigation: { path: 'src/math.js', line: 1 },
                    expectationIndexes: [],
                },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        await assert.rejects(
            stopUnknownSession.runStage(
                'scan',
                'dsh-subagent',
                { taskScope: ['src'], scenarios: [], questions: [], constraints: [] },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
        await assert.rejects(
            stopUnknownSession.publish(
                {
                    findings: [],
                    coverage: ['src'],
                    requirements: [],
                    history: ['不应通过'],
                    reviewedFindings: [
                        {
                            findingId: 'sched-ext-fail-verify',
                            status: 'unverified',
                            reason: '不应通过',
                        },
                    ],
                },
                new AbortController().signal,
            ),
            AuditStopUnknown,
        );
    });
});
