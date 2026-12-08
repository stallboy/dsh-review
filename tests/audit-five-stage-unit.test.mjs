import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { loadAuditHistory } from '../packages/dsh-plugin/dist/host/domain/audit-history.js';
import {
    buildIssuePublication,
    sanitizeMarkdownSection,
} from '../packages/dsh-plugin/dist/host/domain/issue-publication.js';
import { buildFindingView } from '../packages/dsh-plugin/dist/host/domain/issue-review.js';
import { parseReviewMarkdown } from '../packages/dsh-plugin/dist/host/store/frontmatter.js';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store/index.js';
import { planAutoRunnerCandidates } from '../packages/dsh-plugin/dist/host/audit/stage-runner-dispatch.js';
import { planVerifyBatches } from '../packages/dsh-plugin/dist/host/audit/stage-scan-verify.js';
import { AuditStageSession } from '../packages/dsh-plugin/dist/host/audit/stage-session.js';
import { AuditStageState } from '../packages/dsh-plugin/dist/host/audit/stage-state.js';
import { patchFixture, reviewFixture } from './fixtures/contract.mjs';

function makeStubVcs(files, baseRevision = 'a'.repeat(40)) {
    return {
        type: 'git',
        getCurrentBase: async () => baseRevision,
        ensureCleanWorkspace: async () => ({ clean: true, dirtyPaths: [] }),
        revertBusinessWorkspace: async () => ({ clean: true, dirtyPaths: [] }),
        readFileAt: async (_revision, relPath) => {
            const content = files[relPath];
            return content === undefined ? null : content;
        },
        checkPatch: async () => ({ ok: true, message: '' }),
    };
}

function makeStubSource(entries) {
    // entries: Record<relPath, string>
    const map = new Map(Object.entries(entries));
    const readCalls = [];
    return {
        readCalls,
        async listCandidateDirs() {
            const ids = new Set();
            for (const p of map.keys()) {
                const m = /^\.ai-review\/(\d{4}-\d{2}\/[^/]+)\/review\.md$/.exec(p);
                if (m) ids.add(m[1]);
            }
            return [...ids].sort();
        },
        async listDirEntries(month, slug) {
            const prefix = `.ai-review/${month}/${slug}/`;
            const names = [];
            for (const p of map.keys()) {
                if (p.startsWith(prefix)) {
                    const rest = p.slice(prefix.length);
                    if (!rest.includes('/')) names.push(rest);
                }
            }
            return names.length > 0 ? names.sort() : null;
        },
        async readReviewText(month, slug) {
            const rel = `.ai-review/${month}/${slug}/review.md`;
            readCalls.push(rel);
            return map.get(rel) ?? null;
        },
        async readPatchText(month, slug, patchName) {
            const rel = `.ai-review/${month}/${slug}/${patchName}`;
            readCalls.push(rel);
            return map.get(rel) ?? null;
        },
        async readPatchBytes(month, slug, patchName) {
            const rel = `.ai-review/${month}/${slug}/${patchName}`;
            readCalls.push(rel);
            const raw = map.get(rel);
            return raw === undefined ? null : Buffer.from(raw, 'utf8');
        },
        async readReviewersText() {
            return 'default_owner: tester\nrules: []\n';
        },
        async listAuditDirs() {
            return [];
        },
        async listAuditIds() {
            return [];
        },
        async readAuditText() {
            return null;
        },
    };
}

function makeVerifyItem(id, file, opts = {}) {
    return {
        subjectId: id,
        lead: {
            leadId: id,
            entry: id,
            path: file,
            line: 1,
            precondition: 'p',
            expected: 'e',
            impact: 'i',
            ...(opts.priorityHint ? { priorityHint: opts.priorityHint } : {}),
            ...(opts.scanExecutor ? { scanExecutor: opts.scanExecutor } : {}),
        },
        question: `检查 ${id}`,
        navigation: opts.navigation ?? [{ path: file, line: 1 }],
        primaryFile: file,
        isMultiFile: Boolean(opts.isMultiFile),
        isolate: Boolean(opts.isolate),
        requirementIndexes: [],
    };
}

describe('五阶段审查工具与防呆护栏单元测试', () => {
    test('sanitizeMarkdownSection 闭合未闭合代码围栏、降级正文一级标题并保留代码块内 # 注释', () => {
        const raw = [
            '# 主标题应降级',
            '正常段落。',
            '```bash',
            '# 代码块内的一级井号注释必须原样保留',
            'echo ok',
            '', // 故意漏掉闭合围栏
        ].join('\n');

        const cleaned = sanitizeMarkdownSection(raw);
        assert.match(cleaned, /^## 主标题应降级/m);
        assert.match(cleaned, /^# 代码块内的一级井号注释必须原样保留$/m);
        assert.match(cleaned, /\n```$/);

        const tildeRaw = '~~~~md\n# 保留\n未闭合内容';
        const tildeCleaned = sanitizeMarkdownSection(tildeRaw);
        assert.match(tildeCleaned, /\n~~~~$/);
        assert.match(tildeCleaned, /^# 保留$/m);

        const longRaw = '```js\n' + 'x'.repeat(200);
        const capped = sanitizeMarkdownSection(longRaw, 40);
        assert.match(capped, /\n```$/);
    });

    test('多行 Markdown 正文落盘经 parseReviewMarkdown 往返不丢节，且 buildFindingView 去格式提取纯文本摘要', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-md-roundtrip-'));
        t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

        const summaryMd = [
            '# 误写的一级标题',
            '- 首条要点 **加粗说明**',
            '```ts',
            '# 审核记录',
            'const x = 1;',
            // 故意未闭合围栏，测试 sanitizeMarkdownSection 自动兜底
        ].join('\n');
        const rootCauseMd = '# 根因小节\n多行根因说明。\n\n第二段。';
        const repairPlanMd = '1. 第一步修改 `src/a.js`\n2. 第二步补充单测';

        const built = await buildIssuePublication(dir, {
            auditId: '20261207-100000-repo',
            baseRevision: 'a'.repeat(40),
            scope: '.',
            trigger: 'manual',
            previousAudit: null,
            owner: 'tester',
            existingByFindingId: new Map(),
            existingDirIds: new Set(),
            findings: [
                {
                    findingId: 'md-multiline-issue',
                    title: 'core: 多行 Markdown 护栏测试',
                    module: 'core',
                    auditType: 'bugfix',
                    issueKind: 'confirm',
                    dependsOn: null,
                    priority: 'P2',
                    reason: '确认存在缺陷',
                    problemSummary: summaryMd,
                    rootCause: rootCauseMd,
                    repairPlan: repairPlanMd,
                    tags: [],
                    evidence: [
                        { path: 'src/a.js', line: 1, excerpt: 'const a = 1;', reason: '证据' },
                    ],
                    proposals: [],
                },
            ],
            reviewedExternal: [],
            coverageLines: ['src/a.js'],
            requirementLines: [],
            historyLines: [],
        });

        const parsed = parseReviewMarkdown(built.candidates[0].review);
        assert.match(parsed.sections.problem, /## 误写的一级标题/);
        assert.match(parsed.sections.problem, /# 审核记录/);
        assert.match(parsed.sections.rootCause, /## 根因小节/);
        assert.match(parsed.sections.rootCause, /第二段。/);
        assert.match(parsed.sections.solution, /第一步修改/);
        assert.match(parsed.sections.solution, /第二步补充单测/);

        const view = buildFindingView({
            id: built.candidates[0].id,
            meta: { ...parsed.meta, observations: [] },
            sections: parsed.sections,
        });
        assert.equal(view.summary, '误写的一级标题');
    });

    test('planVerifyBatches：economy 按 20 切片，deep 严格保序且相邻同文件 ≤3 静默微合批并隔离 P0/多文件/isolate', () => {
        const many = Array.from({ length: 23 }, (_, i) => makeVerifyItem(`E${i + 1}`, 'src/a.js'));
        const ecoBatches = planVerifyBatches(many, 'economy');
        assert.deepEqual(
            ecoBatches.map((b) => b.length),
            [20, 3],
        );

        const deepItems = [
            makeVerifyItem('D1', 'src/a.js'),
            makeVerifyItem('D2', 'src/a.js'),
            makeVerifyItem('D3', 'src/a.js'),
            makeVerifyItem('D4', 'src/a.js'), // 超过 3，落入下一批
            makeVerifyItem('D5', 'src/b.js'), // 换文件切批
            makeVerifyItem('D6', 'src/a.js'), // 不得重排回前面 a.js 批次
            makeVerifyItem('D7', 'src/a.js', { priorityHint: 'P0' }), // P0 严格单条隔离
            makeVerifyItem('D8', 'src/a.js', { isolate: true }), // isolate 严格单条隔离
            makeVerifyItem('D9', 'src/a.js', { isMultiFile: true }), // 跨文件调用链严格单条隔离
            makeVerifyItem('D10', 'src/a.js'),
            makeVerifyItem('D11', 'src/a.js'),
        ];
        const deepBatches = planVerifyBatches(deepItems, 'deep');
        assert.deepEqual(
            deepBatches.map((b) => b.map((x) => x.subjectId)),
            [
                ['D1', 'D2', 'D3'],
                ['D4'],
                ['D5'],
                ['D6'],
                ['D7'],
                ['D8'],
                ['D9'],
                ['D10', 'D11'],
            ],
        );
    });

    test('planAutoRunnerCandidates：覆盖 on_failure / never / direct / 双外部 A→B 回退与显式 runner 权限拦截', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-route-plan-'));
        t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
        const baseOpts = {
            auditId: '20261207-101000-route',
            root: dir,
            scope: '.',
            baseRevision: 'a'.repeat(40),
            trigger: 'manual',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs: makeStubVcs({}),
            store: new ReviewStore(dir),
        };

        // 1) on_failure + 双外部 + avoid codex => claude -> codex -> dsh-subagent
        const s1 = new AuditStageState({
            ...baseOpts,
            stageExecutors: ['codex', 'claude'],
            stageFallbackPolicy: 'on_failure',
        });
        assert.deepEqual(
            planAutoRunnerCandidates(s1, { avoidExecutors: new Set(['codex']) }).candidates,
            ['claude', 'codex', 'dsh-subagent'],
        );

        // 2) never + 双外部 => 允许 A -> B 但排除 dsh-subagent
        const s2 = new AuditStageState({
            ...baseOpts,
            stageExecutors: ['codex', 'claude'],
            stageFallbackPolicy: 'never',
        });
        assert.deepEqual(
            planAutoRunnerCandidates(s2, { avoidExecutors: new Set(['codex']) }).candidates,
            ['claude', 'codex'],
        );
        s2.failedRunners.set('codex', 'auth');
        s2.failedRunners.set('claude', 'unavailable');
        const shortCircuit = planAutoRunnerCandidates(s2);
        assert.deepEqual(shortCircuit.candidates, []);
        assert.equal(shortCircuit.circuitShortCircuit?.reason, 'unavailable');

        // 3) direct => 始终仅 dsh-subagent
        const s3 = new AuditStageState({
            ...baseOpts,
            stageExecutors: ['codex', 'claude'],
            stageFallbackPolicy: 'direct',
        });
        assert.deepEqual(planAutoRunnerCandidates(s3).candidates, ['dsh-subagent']);

        // 4) 非自检会话禁止显式传 runner；allowExplicitRunner=true 允许自检定向探测
        assert.throws(
            () => planAutoRunnerCandidates(s1, { explicitRunner: 'codex' }),
            /不允许显式传入 runner/,
        );
        const sSelf = new AuditStageState({
            ...baseOpts,
            stageExecutors: ['codex', 'claude'],
            stageFallbackPolicy: 'on_failure',
            allowExplicitRunner: true,
        });
        assert.deepEqual(
            planAutoRunnerCandidates(sSelf, { explicitRunner: 'claude' }).candidates,
            ['claude', 'dsh-subagent'],
        );
    });

    test('阶段 0 轻量 Frontmatter 扫描跳过 closed 补丁读取、暴露 brokenRecords 并精准过滤 effectiveIgnored', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-hist-light-'));
        t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
        const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
        const expired = new Date(Date.now() - 60 * 86_400_000).toISOString();
        const base = 'a'.repeat(40);

        const { sha256Hex } = await import('./fixtures/contract.mjs');
        const sha = sha256Hex(patchFixture());
        const source = makeStubSource({
            '.ai-review/2026-11/closed-item/review.md': reviewFixture('closed-item', {
                findingId: 'closed-item',
                baseRevision: JSON.stringify(base),
                recordRevision: 2,
                status: 'closed',
                resolution: 'approved',
                repairAttempts: `\n  - id: 1\n    option_id: opt-a\n    patch_id: 1\n    base_revision: ${JSON.stringify(base)}\n    actor: tester\n    at: "2026-11-12T08:00:00Z"\n    apply_mode: program_strict\n    result: applied\n    restored: false\n    evidence: "ok"`,
                approval: `\n  option_id: opt-a\n  patch_id: 1\n  record_revision: 1\n  repair_attempt_id: 1\n  base_revision: ${JSON.stringify(base)}\n  patch_sha256: "${sha}"\n  approved_by: tester\n  approved_at: "2026-11-12T08:00:00Z"\n  gate_checks: ["node --version"]\n  gate_results:\n    - command: "node --version"\n      exit_code: 0\n      duration_ms: 5\n  confirmed_decisions: []\n  waived_decisions: []`,
            }),
            '.ai-review/2026-11/closed-item/001.patch': patchFixture(),
            '.ai-review/2026-11/active-ignored/review.md': reviewFixture('active-ignored', {
                findingId: 'active-ignored',
                baseRevision: JSON.stringify(base),
                status: 'rejected',
                updatedAt: recent,
                rejection: `\n  rejected_by: alice\n  rejected_at: "${recent}"\n  reason: "有意保留"\n  category: intentional_design`,
            }),
            '.ai-review/2026-11/active-ignored/001.patch': patchFixture(),
            '.ai-review/2026-11/expired-ignored/review.md': reviewFixture('expired-ignored', {
                findingId: 'expired-ignored',
                baseRevision: JSON.stringify(base),
                status: 'rejected',
                createdAt: expired,
                updatedAt: expired,
                rejection: `\n  rejected_by: alice\n  rejected_at: "${expired}"\n  reason: "已超期"\n  category: out_of_scope`,
            }),
            '.ai-review/2026-11/expired-ignored/001.patch': patchFixture(),
            '.ai-review/2026-11/resumed-item/review.md': reviewFixture('resumed-item', {
                findingId: 'resumed-item',
                baseRevision: JSON.stringify(base),
                status: 'open',
                updatedAt: recent,
                decisions: `\n  - action: accept_as_is\n    actor: bob\n    at: "${recent}"\n    reason: "曾忽略"\n  - action: resume_review\n    actor: bob\n    at: "${recent}"\n    reason: "已恢复"`,
            }),
            '.ai-review/2026-11/resumed-item/001.patch': patchFixture(),
            '.ai-review/2026-11/broken-yaml/review.md': '---\nnot_valid_schema: [\n---\n',
        });

        const snap = await loadAuditHistory(new ReviewStore(dir), source, '.', new Date(), 30);
        // 关键：closed 记录的 001.patch 不得被读取
        assert.equal(
            source.readCalls.some((p) => p.includes('closed-item/001.patch')),
            false,
            `closed 记录不应读取补丁字节：${JSON.stringify(source.readCalls)}`,
        );
        assert.equal(
            snap.brokenRecords.length,
            1,
            `brokenRecords=${JSON.stringify(snap.brokenRecords)}`,
        );
        assert.equal(snap.brokenRecords[0].id, '2026-11/broken-yaml');
        // effectiveIgnored 仅包含 active === true && inBlockingWindow === true 的项
        assert.deepEqual(
            snap.effectiveIgnored.map((i) => i.findingId),
            ['active-ignored'],
        );
    });

    test('阶段 0 零待核验零 AI 耗时、confirmed 自动接入 auditPatch，且 verify 漏返归 skippedIds / 逐条前置校验 / 软时间片与独立性退化披露生效', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-five-stage-flow-'));
        t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
        await mkdir(path.join(dir, '.ai-review'), { recursive: true });
        await writeFile(
            path.join(dir, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nrules: []\n',
            'utf8',
        );
        await writeFile(
            path.join(dir, 'package.json'),
            JSON.stringify({ name: 'stub', scripts: { test: 'node -v' } }),
            'utf8',
        );

        const base = 'b'.repeat(40);
        const files = {
            'src/a.js': 'export const a = 1;\n',
            'src/b.js': 'export const b = 2;\n',
            'package.json': JSON.stringify({ name: 'stub', scripts: { test: 'node -v' } }),
        };
        const extReviewText = reviewFixture('ext-still-bug', {
            findingId: 'ext-still-bug',
            baseRevision: JSON.stringify(base),
            issueKind: 'confirm',
            patches: '[]',
            options: '[]',
            commitMessage: 'null',
            status: 'human_takeover',
            verification: 'awaiting',
            targetFiles: '["src/a.js"]',
            decisions:
                '\n  - action: external_completed\n    actor: alice\n    at: "2026-12-01T00:00:00Z"\n    reason: "声称已修"',
        });
        await mkdir(path.join(dir, '.ai-review', '2026-11', 'ext-still-bug'), { recursive: true });
        await writeFile(
            path.join(dir, '.ai-review', '2026-11', 'ext-still-bug', 'review.md'),
            extReviewText,
            'utf8',
        );
        const source = makeStubSource({
            '.ai-review/2026-11/ext-still-bug/review.md': extReviewText,
        });

        let scanCall = 0;
        let patchExecutorCalls = 0;
        const session = new AuditStageSession({
            auditId: '20261207-102000-flow',
            root: dir,
            scope: '.',
            baseRevision: base,
            trigger: 'scheduled',
            auditMode: 'deep',
            owner: 'tester',
            note: '',
            deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
            vcs: makeStubVcs(files, base),
            store: new ReviewStore(dir),
            source,
            stageExecutors: ['codex', 'claude'],
            isHeadlessChannel: true,
            headlessSliceSoftLimitMs: 1, // 强制多批场景在第 1 批结束后触发 slice_budget
            executor: async (req) => {
                if (req.stage === 'history_review') {
                    return {
                        ok: true,
                        executorUsed: req.runner,
                        output: {
                            results: [
                                {
                                    findingId: 'ext-still-bug',
                                    verdict: 'confirmed',
                                    reason: '外部修复未生效，src/a.js 仍为旧值',
                                    evidence: [
                                        {
                                            path: 'src/a.js',
                                            line: 1,
                                            excerpt: 'export const a = 1;',
                                            reason: '问题仍存在',
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                if (req.stage === 'scan') {
                    scanCall += 1;
                    // 第一次由 codex 扫出 L1，第二次由 claude 扫出 L2，验证按单条线索追踪 scanExecutor
                    if (scanCall === 1) {
                        return {
                            ok: true,
                            executorUsed: 'codex',
                            output: {
                                leads: [
                                    {
                                        leadId: 'L1',
                                        entry: 'a',
                                        path: 'src/a.js',
                                        line: 1,
                                        precondition: 'p',
                                        expected: 'e',
                                        impact: 'i',
                                    },
                                ],
                                coverage: ['src/a.js'],
                                limits: [],
                            },
                        };
                    }
                    return {
                        ok: true,
                        executorUsed: 'claude',
                        output: {
                            leads: [
                                {
                                    leadId: 'L2',
                                    entry: 'b',
                                    path: 'src/b.js',
                                    line: 1,
                                    precondition: 'p',
                                    expected: 'e',
                                    impact: 'i',
                                },
                            ],
                            coverage: ['src/b.js'],
                            limits: [],
                        },
                    };
                }
                if (req.stage === 'verify') {
                    // 稍微延时确保超过 1ms 软时间片，触发第 2 批 slice_budget
                    await new Promise((r) => setTimeout(r, 15));
                    // 故意漏返若批次含 L-missing 的结果，验证归入 skippedIds
                    const m = req.prompt.match(/"subjectId": "([^"]+)"/);
                    const sid = m ? m[1] : 'L1';
                    if (sid === 'L2') {
                        return {
                            ok: true,
                            executorUsed: 'claude', // 与 L2.scanExecutor='claude' 同执行器 -> independenceDegraded=true
                            output: { results: [] }, // 故意漏返 -> skippedIds
                        };
                    }
                    return {
                        ok: true,
                        executorUsed: 'codex', // 与 L1.scanExecutor='codex' 同执行器 -> independenceDegraded=true
                        output: {
                            results: [
                                {
                                    subjectId: 'L1',
                                    verdict: 'confirmed',
                                    reason: '确认 a=1',
                                    evidence: [
                                        {
                                            path: 'src/a.js',
                                            line: 1,
                                            excerpt: 'export const a = 1;',
                                            reason: '源码行',
                                        },
                                    ],
                                },
                            ],
                        },
                    };
                }
                // stage === 'patch'
                patchExecutorCalls += 1;
                return {
                    ok: true,
                    executorUsed: req.runner,
                    output: {
                        results: [
                            {
                                subjectId: 'ext-still-bug',
                                status: 'blocked',
                                optionId: '',
                                title: '',
                                patchPath: '',
                                summary: '改走人工确认',
                                tradeoff: '涉及外部兼容',
                                confidence: 60,
                                humanDecisions: [],
                                reason: '需外部对齐',
                            },
                        ],
                    },
                };
            },
        });

        const sig = new AbortController().signal;

        // 1) 阶段 0：确认仍存在的外部完成项同时写入 verifiedExternal 与 verified
        const hRes = await session.runHistoryReview({}, sig);
        assert.equal(hRes.ok, true);
        assert.equal(hRes.subagentSkipped, false);
        assert.equal(hRes.completedResults[0].verdict, 'confirmed');

        // 2) 两次初审：分别由 codex 与 claude 扫出 L1 / L2
        await session.runScan({ taskScope: ['src/a.js'] }, sig);
        await session.runScan({ taskScope: ['src/b.js'] }, sig);

        // 3) deep 模式下不同文件 L1/L2 拆 2 批，Headless 软时间片在第 1 批后优雅截断返回 slice_budget
        const vSlice = await session.runVerify(
            {
                items: [
                    { subjectId: 'L1', question: '检查 a 常量' },
                    { subjectId: 'L2', question: '检查 b 常量' },
                ],
            },
            sig,
        );
        assert.equal(vSlice.ok, true);
        assert.equal(vSlice.stopReason, 'slice_budget');
        assert.deepEqual(vSlice.skippedIds, ['L2']);
        assert.equal(vSlice.completedResults.length, 1);
        assert.equal(vSlice.completedResults[0].independenceDegraded, true);

        // 4) 补跑 L2，子代理故意漏返结果 -> 归入 skippedIds 而非误判为 insufficient_evidence
        const vMissing = await session.runVerify(
            { items: [{ subjectId: 'L2', question: '检查 b 常量' }] },
            sig,
        );
        assert.deepEqual(vMissing.skippedIds, ['L2']);
        assert.equal(vMissing.completedResults.length, 0);

        // 5) auditPatch 逐条前置校验：非法条目（不存在路径）仅拒收该条，同批合法条目（阶段 0 confirmed 的 ext-still-bug）照常进入子代理
        const pRes = await session.runPatch(
            {
                items: [
                    {
                        subjectId: 'L1',
                        allowedPaths: ['src/does-not-exist.js'],
                        gateCommands: ['npm test'],
                    },
                    {
                        subjectId: 'ext-still-bug',
                        allowedPaths: ['src/a.js'],
                        gateCommands: ['npm test'],
                    },
                ],
            },
            sig,
        );
        assert.equal(patchExecutorCalls, 1);
        assert.equal(pRes.ok, true);
        assert.equal(
            pRes.completedResults.find((r) => r.subjectId === 'L1')?.reason,
            'invalid_input',
        );
        assert.equal(
            pRes.completedResults.find((r) => r.subjectId === 'ext-still-bug')?.status,
            'blocked',
        );

        // 6) publish：全员同执行器复核时自动追加独立性退化披露，且无需手填 reviewedFindings 也能合并阶段 0 结论
        const pub = await session.publish(
            {
                findings: [
                    {
                        subjectId: 'L1',
                        findingId: 'l1-issue',
                        title: 'core: L1 常量问题',
                        priority: 'P2',
                        kind: 'confirm',
                        repairPlan: '调整 a 常量',
                    },
                ],
                coverage: ['已覆盖 src/a.js'],
                requirements: [],
                history: ['已复核历史项'],
            },
            sig,
        );
        assert.equal(pub.ok, true);
        const auditMd = await readFile(path.join(dir, pub.reportPath), 'utf8');
        assert.match(auditMd, /独立性降级披露/);
    });

    test('整体审查回归：全角/NBSP 标题降级、补扫 leadId 消歧、阶段 0 unavailable 写 unverified 与重启收缩发布不覆写外部项', async (t) => {
        // 1) sanitizeMarkdownSection 对齐 parseBodySections 的 /^#\s+/（含全角空格与 NBSP 及裸 \r）
        const sanitized = sanitizeMarkdownSection('#\u3000审核记录\r#\u00a0需人工判断项\n正文');
        assert.doesNotMatch(sanitized, /^#\s+/m);
        assert.match(sanitized, /^## 审核记录$/m);
        assert.match(sanitized, /^## 需人工判断项$/m);

        // 2) 多次 auditScan 返回同名 L001 自动消歧 + 阶段 0 unavailable 写 unverified + 重启收缩不覆写阶段 0 外部项
        const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-holistic-stage1-'));
        t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
        await mkdir(path.join(dir, '.ai-review', '2026-11', 'ext-p0-item'), { recursive: true });
        await mkdir(path.join(dir, '.ai-review', '2026-11', 'closed-no-judge'), { recursive: true });
        await writeFile(
            path.join(dir, '.ai-review', 'reviewers.yml'),
            'default_owner: tester\nrules: []\n',
            'utf8',
        );
        const base = 'c'.repeat(40);
        const files = { 'src/a.js': 'export const a = 1;\n' };
        const extReviewText = reviewFixture('ext-p0-item', {
            findingId: 'ext-p0-item',
            module: 'auth',
            title: 'auth: 关键权限绕过',
            priority: 'P0',
            baseRevision: JSON.stringify(base),
            issueKind: 'confirm',
            patches: '[]',
            options: '[]',
            commitMessage: 'null',
            status: 'human_takeover',
            verification: 'awaiting',
            targetFiles: '["src/a.js"]',
            decisions:
                '\n  - action: external_completed\n    actor: alice\n    at: "2026-12-01T00:00:00Z"\n    reason: "已外部修复"',
        });
        const brokenClosedNoJudge = reviewFixture('closed-no-judge', {
            findingId: 'closed-no-judge',
            baseRevision: JSON.stringify(base),
            issueKind: 'confirm',
            patches: '[]',
            options: '[]',
            commitMessage: 'null',
            status: 'closed',
            resolution: 'external_verified',
            targetFiles: '["src/a.js"]',
            bodyLines: ['# 问题与影响', '缺少需人工判断项章节'],
        });
        await writeFile(
            path.join(dir, '.ai-review', '2026-11', 'ext-p0-item', 'review.md'),
            extReviewText,
            'utf8',
        );
        await writeFile(
            path.join(dir, '.ai-review', '2026-11', 'closed-no-judge', 'review.md'),
            brokenClosedNoJudge,
            'utf8',
        );
        const source = makeStubSource({
            '.ai-review/2026-11/ext-p0-item/review.md': extReviewText,
            '.ai-review/2026-11/closed-no-judge/review.md': brokenClosedNoJudge,
        });

        const historySnap = await loadAuditHistory(new ReviewStore(dir), source, '.');
        assert.ok(
            historySnap.brokenRecords.some((b) => b.id === '2026-11/closed-no-judge'),
            'skipClosedPatchValidation 仍须暴露缺少 # 需人工判断项 的 closed 损坏记录',
        );

        const stateFile = path.join(dir, 'stage-state.json');
        const sig = new AbortController().signal;
        const makeSession = (executor) =>
            new AuditStageSession({
                auditId: '20261208-100000-holistic',
                root: dir,
                scope: '.',
                baseRevision: base,
                trigger: 'scheduled',
                auditMode: 'deep',
                owner: 'tester',
                note: '',
                deadlineAt: new Date(Date.now() + 3600_000).toISOString(),
                vcs: makeStubVcs(files, base),
                store: new ReviewStore(dir),
                source,
                stageExecutors: ['codex'],
                stageFallbackPolicy: 'never',
                stateFilePath: stateFile,
                executor,
            });

        // 2a) 阶段 0 子批返回 unavailable 时自动写入 unverified，避免定时审查 publish 死锁
        const sUnavail = makeSession(async () => ({
            ok: false,
            reason: 'unavailable',
            diagnostic: 'codex 离线',
        }));
        const hUnavail = await sUnavail.runHistoryReview({}, sig);
        assert.equal(hUnavail.stopReason, 'all_runners_unavailable');
        const pubUnavail = await sUnavail.publish(
            { findings: [], coverage: ['已处理'], requirements: [], history: ['离线降级'] },
            sig,
        );
        assert.equal(pubUnavail.ok, true);

        // 2b) 阶段 0 confirmed + 重复补扫 L001 消歧 + 重启收缩发布无损保留外部项标题与 P0
        const sMain = makeSession(async (req) => {
            if (req.stage === 'history_review') {
                return {
                    ok: true,
                    executorUsed: 'codex',
                    output: {
                        results: [
                            {
                                findingId: 'ext-p0-item',
                                verdict: 'confirmed',
                                reason: '问题仍在',
                                evidence: [
                                    {
                                        path: 'src/a.js',
                                        line: 1,
                                        excerpt: 'export const a = 1;',
                                        reason: '复现确认',
                                    },
                                ],
                            },
                        ],
                    },
                };
            }
            return {
                ok: true,
                executorUsed: 'codex',
                output: {
                    leads: [
                        {
                            leadId: 'L001',
                            entry: 'a',
                            path: 'src/a.js',
                            line: 1,
                            precondition: 'p',
                            expected: 'e',
                            impact: 'i',
                        },
                    ],
                    coverage: ['src/a.js'],
                    limits: [],
                },
            };
        });
        await sMain.runHistoryReview({}, sig);
        const scan1 = await sMain.runScan({ taskScope: ['.'] }, sig);
        const scan2 = await sMain.runScan({ taskScope: ['.'] }, sig);
        assert.equal(scan1.leads[0].leadId, 'L001');
        assert.equal(scan2.leads[0].leadId, 'L001-2', '补扫同名 L001 必须自动消歧不覆写');

        const recovered = makeSession(async () => ({ ok: false, reason: 'unavailable' }));
        assert.equal(await recovered.restoreFromDisk(), true);
        const recoveryPub = await recovered.buildRecoveryPublication();
        assert.ok(recoveryPub);
        assert.equal(
            recoveryPub.findings.some((f) => f.subjectId === 'ext-p0-item'),
            false,
            '未出补丁的阶段 0 确认外部项不得塞入 findings[] 覆写原标题与优先级',
        );
        assert.ok(
            recoveryPub.reviewedFindings.some(
                (r) => r.findingId === 'ext-p0-item' && r.status === 'confirmed',
            ),
        );
    });
});
