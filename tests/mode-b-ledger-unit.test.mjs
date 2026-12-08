import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { describe } from 'node:test';
import {
    appendReviewHistorySection,
    parseModeBAssistantOutput,
    parseModeBMetaFile,
    synthesizeModeBReview,
    validateModeBMetadataObject,
} from '../packages/dsh-plugin/dist/host/domain/mode-b-ledger.js';
import {
    buildModeBPrompt,
    buildModeCPrompt,
    loadModeCSystemPrompt,
    loadProposalSystemPrompt,
} from '../packages/dsh-plugin/dist/host/runtime/runner.js';
import {
    parseReviewMarkdown,
    serializeReviewMarkdown,
} from '../packages/dsh-plugin/dist/host/store/frontmatter.js';
import { patchFixture, sha256Hex } from './fixtures/contract.mjs';

function makeBaseMeta() {
    const p1 = patchFixture();
    const p2 = patchFixture({ to: 'export const add = (a, b) => Number(a) + Number(b);' });
    return {
        schemaVersion: 1,
        findingId: 'math-bug',
        title: 'math: 修复加法实现',
        module: 'math',
        auditType: 'bugfix',
        issueKind: 'repair',
        dependsOn: null,
        priority: 'P1',
        baseRevision: 'base-v1',
        createdAt: '2026-11-01T10:00:00Z',
        updatedAt: '2026-11-01T10:00:00Z',
        owner: 'tester',
        tags: ['unit'],
        ticket: null,
        status: 'open',
        pause: {
            reason: '等待版本冻结结束',
            actor: 'tester',
            at: '2026-11-01T10:01:00Z',
        },
        verification: null,
        resolution: null,
        targetFiles: ['src/math.js'],
        recordRevision: 2,
        patches: [
            {
                id: 1,
                patch: '001.patch',
                optionId: 'opt-a',
                baseRevision: 'base-v1',
                author: 'ai',
                sha256: sha256Hex(p1),
            },
            {
                id: 2,
                patch: '002.patch',
                optionId: 'opt-b',
                baseRevision: 'base-v1',
                author: 'ai',
                sha256: sha256Hex(p2),
            },
        ],
        options: [
            {
                id: 'opt-a',
                title: '方案 A',
                tradeoff: '改动最小',
                confidence: 0.9,
                currentPatch: 1,
                gateChecks: ['node --version'],
                extra: { custom_opt_flag: true },
            },
            {
                id: 'opt-b',
                title: '方案 B',
                tradeoff: '显式数值转换',
                confidence: 0.85,
                currentPatch: 2,
                gateChecks: ['node --version'],
            },
        ],
        observations: [],
        decisions: [],
        repairAttempts: [],
        comments: [
            {
                id: 'c-gen',
                revision: 1,
                file: '',
                line: 0,
                author: 'reviewer',
                content: '补充边界校验',
                status: 'unresolved',
            },
            {
                id: 'c-a',
                revision: 2,
                optionId: 'opt-a',
                patchId: 1,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'reviewer',
                content: '方案 A 需处理 NaN',
                status: 'unresolved',
            },
            {
                id: 'c-b',
                revision: 2,
                optionId: 'opt-b',
                patchId: 2,
                file: 'src/math.js',
                line: 1,
                side: 'RIGHT',
                author: 'reviewer',
                content: '方案 B 注释需补充',
                status: 'unresolved',
            },
        ],
        humanDecisions: [
            {
                id: 'hd-1',
                question: '是否允许隐式转数字？',
                note: '原备注',
                extra: { decision_meta: 'keep-me' },
            },
        ],
        approval: null,
        approvalHistory: [],
        rejection: null,
        commitMessage: 'math: 修复加法实现',
        extra: { future_top_flag: { keep: 42 } },
    };
}

describe('mode-b-ledger-unit', () => {
    test('AC-ISSUE-OPTIONS：parseModeBAssistantOutput 精确处理内嵌围栏的 summary、不误杀自然语言 JSON 片段并拦截非法字段', () => {
        assert.deepEqual(parseModeBAssistantOutput('已完成 003.patch 写入。'), { found: false });

        // 自然语言与非 json 代码块中的普通 JSON 对象不得误杀合法 Mode B 修订
        assert.deepEqual(
            parseModeBAssistantOutput('已将默认返回改为 {"ok": true}，补丁已写入 003.patch。'),
            { found: false },
        );
        assert.deepEqual(
            parseModeBAssistantOutput('```ts\nconst cfg = {"retry": 3};\n```\n已完成修订。'),
            { found: false },
        );

        // 合法 summary 内嵌字面 ``` 代码围栏（JSON 字符串中 \n 转义）不得触发外层围栏提前截断
        const summaryWithFence = '修复示例：\n```ts\nconst a = 1;\n```';
        const fencedWithInnerTicks = parseModeBAssistantOutput(
            `已生成新补丁。\n\`\`\`json\n${JSON.stringify({ summary: summaryWithFence, commentUpdates: [{ id: 'c-a', status: 'resolved', note: '已处理' }] })}\n\`\`\``,
        );
        assert.equal(fencedWithInnerTicks.found, true);
        assert.equal(fencedWithInnerTicks.ok, true);
        assert.equal(fencedWithInnerTicks.value.summary, summaryWithFence);
        assert.equal(fencedWithInnerTicks.value.commentUpdates?.[0]?.id, 'c-a');

        // 尾随自然语言包含 {} 时仍能正确提取前文的 Mode B JSON 对象
        const trailingBraces = parseModeBAssistantOutput(
            '{"summary":"修复空参"}\n说明：空参数返回 {}。',
        );
        assert.equal(trailingBraces.found, true);
        assert.equal(trailingBraces.ok, true);
        assert.equal(trailingBraces.value.summary, '修复空参');

        // 首尾均为花括号但中间含自然语言多对象时，通过线性平衡括号扫描精准提取尾部 Mode B JSON
        const multiObject = parseModeBAssistantOutput(
            '{"ok": true} 已修复，修订说明：{"summary": "修复默认值"}',
        );
        assert.equal(multiObject.found, true);
        assert.equal(multiObject.ok, true);
        assert.equal(multiObject.value.summary, '修复默认值');

        // 支持 ~~~json 与 4 反引号围栏
        const tildeFence = parseModeBAssistantOutput('~~~json\n{"summary":"波浪线围栏"}\n~~~');
        assert.equal(tildeFence.found, true);
        assert.equal(tildeFence.ok, true);
        assert.equal(tildeFence.value.summary, '波浪线围栏');

        const quadBacktick = parseModeBAssistantOutput(
            '````json\n{"summary":"四反引号围栏"}\n````',
        );
        assert.equal(quadBacktick.found, true);
        assert.equal(quadBacktick.ok, true);
        assert.equal(quadBacktick.value.summary, '四反引号围栏');

        // humanDecisions 拒绝含换行的 id，并压平 question/note 换行防正文标题注入
        const badDecisionId = validateModeBMetadataObject({
            humanDecisions: [{ id: 'hd\n# 审核记录', question: 'q' }],
        });
        assert.equal(badDecisionId.ok, false);
        const flattenedDecision = validateModeBMetadataObject({
            humanDecisions: [{ id: 'hd-2', question: '第一行\n# 审核记录', note: '注1\r\n注2' }],
        });
        assert.equal(flattenedDecision.ok, true);
        assert.equal(flattenedDecision.value.humanDecisions?.[0]?.question, '第一行 # 审核记录');
        assert.equal(flattenedDecision.value.humanDecisions?.[0]?.note, '注1 注2');

        const rawJson = parseModeBAssistantOutput('{"summary":"Rebase 到最新基线"}');
        assert.equal(rawJson.found, true);
        assert.equal(rawJson.ok, true);
        assert.equal(rawJson.value.summary, 'Rebase 到最新基线');

        const brokenFence = parseModeBAssistantOutput('```json\n{invalid}\n```');
        assert.equal(brokenFence.found, true);
        assert.equal(brokenFence.ok, false);

        const forbiddenKey = parseModeBAssistantOutput('{"owner":"hacker","summary":"x"}');
        assert.equal(forbiddenKey.found, true);
        assert.equal(forbiddenKey.ok, false);
        assert.match(forbiddenKey.errors.join('\n'), /owner/);

        const dupComment = validateModeBMetadataObject({
            commentUpdates: [
                { id: 'c1', status: 'resolved' },
                { id: 'c1', status: 'partial' },
            ],
        });
        assert.equal(dupComment.ok, false);
        assert.match(dupComment.errors.join('\n'), /重复评论 ID/);

        const emptyMeta = parseModeBMetaFile('   ');
        assert.equal(emptyMeta.ok, false);
    });

    test('AC-ISSUE-OPTIONS / I14 / I16：synthesizeModeBReview 精确计算 sha256、保留扩展键与 pause、同步判断项正文并清洗多行摘要', () => {
        const oldMeta = makeBaseMeta();
        const oldBody = [
            '# 问题与影响',
            '示例正文',
            '',
            '# 需人工判断项',
            '',
            '- **hd-1**：是否允许隐式转数字？（原备注）',
            '',
            '# 审核记录',
            '',
            '## 记录版本 1',
            '- 初始创建。',
            '',
        ].join('\n');
        const p3Text = [
            'diff --git a/src/math.js b/src/math.js',
            '--- a/src/math.js',
            '+++ b/src/math.js',
            '@@ -1 +1 @@',
            '-export const add = (a, b) => a - b;',
            '+export const add = (a, b) => a + b;',
            'diff --git a/src/extra.js b/src/extra.js',
            '--- /dev/null',
            '+++ b/src/extra.js',
            '@@ -0,0 +1 @@',
            '+export const ok = true;',
            '',
        ].join('\n');
        const p3Bytes = Buffer.from(p3Text, 'utf8');

        const res = synthesizeModeBReview({
            oldMeta,
            oldBody,
            targetOptionId: 'opt-a',
            targetBase: 'base-v2',
            newPatchId: 3,
            newPatchFile: '003.patch',
            newPatchBytes: p3Bytes,
            newPatchPaths: ['src/math.js', 'src/extra.js'],
            intent: 'revise',
            metadata: {
                summary: '# 试图劫持的一级标题\n\n```ts\nconst x = 1;',
                commentUpdates: [
                    { id: 'c-gen', status: 'partial', note: '已处理边界' },
                    { id: 'c-a', status: 'resolved', note: '已修 NaN' },
                ],
                humanDecisions: [
                    { id: 'hd-1', question: '是否允许隐式转数字？', note: '更新备注' },
                ],
            },
        });
        assert.equal(res.ok, true, res.ok ? '' : res.errors.join('\n'));
        assert.equal(res.nextMeta.recordRevision, 3);
        assert.equal(res.nextMeta.baseRevision, 'base-v2');
        assert.deepEqual(res.nextMeta.targetFiles, ['src/math.js', 'src/extra.js']);
        assert.equal(res.nextMeta.patches.length, 3);
        assert.equal(res.nextMeta.patches[2].sha256, sha256Hex(p3Bytes));
        assert.equal(res.nextMeta.options[0].currentPatch, 3);
        assert.deepEqual(res.nextMeta.options[0].extra, { custom_opt_flag: true });
        assert.equal(res.nextMeta.options[1].currentPatch, 2);
        assert.deepEqual(res.nextMeta.pause, oldMeta.pause);
        assert.deepEqual(res.nextMeta.extra, oldMeta.extra);
        assert.deepEqual(res.nextMeta.humanDecisions[0].extra, { decision_meta: 'keep-me' });
        assert.equal(res.nextMeta.comments[0].status, 'partial');
        assert.equal(res.nextMeta.comments[1].status, 'resolved');
        assert.equal(res.nextMeta.comments[2].status, 'unresolved');

        // 多行摘要安全清洗：一级标题降级、未闭合代码围栏自动闭合，且 # 需人工判断项同步更新
        assert.doesNotMatch(res.nextBody, /^# 试图劫持的一级标题$/m);
        assert.match(res.nextBody, /^## 试图劫持的一级标题$/m);
        assert.match(
            res.nextBody,
            /# 需人工判断项\n\n- \*\*hd-1\*\*：是否允许隐式转数字？（更新备注）/,
        );
        assert.equal((res.nextBody.match(/^```/gm) ?? []).length % 2, 0);

        // 序列化往返可无损解析
        const serialized = serializeReviewMarkdown(res.nextMeta, res.nextBody);
        const reparsed = parseReviewMarkdown(serialized);
        assert.equal(reparsed.meta.recordRevision, 3);
        assert.equal(reparsed.meta.patches[2].sha256, sha256Hex(p3Bytes));
        assert.deepEqual(reparsed.meta.extra, oldMeta.extra);
    });

    test('I16：synthesizeModeBReview 拒绝跨方案评论更新与不存在评论 ID', () => {
        const oldMeta = makeBaseMeta();
        const p3Bytes = Buffer.from(patchFixture(), 'utf8');
        const res = synthesizeModeBReview({
            oldMeta,
            oldBody: '# 审核记录\n',
            targetOptionId: 'opt-a',
            targetBase: 'base-v2',
            newPatchId: 3,
            newPatchFile: '003.patch',
            newPatchBytes: p3Bytes,
            newPatchPaths: ['src/math.js'],
            metadata: {
                commentUpdates: [
                    { id: 'c-b', status: 'resolved' },
                    { id: 'c-missing', status: 'resolved' },
                ],
            },
        });
        assert.equal(res.ok, false);
        assert.ok(res.errors.some((e) => e.includes('c-b')));
        assert.ok(res.errors.some((e) => e.includes('c-missing')));
    });

    test('appendReviewHistorySection 围栏感知，不被代码块内字面 `# 审核记录` 欺骗', () => {
        const bodyWithFencedHeading = [
            '# 问题与影响',
            '```md',
            '# 审核记录',
            '```',
            '',
            '# 需人工判断项',
            '- 无',
        ].join('\n');
        const appended = appendReviewHistorySection(
            bodyWithFencedHeading,
            '## 记录版本 2\n- 修订。',
        );
        assert.match(appended, /# 需人工判断项\n- 无\n\n# 审核记录\n\n## 记录版本 2/);
    });

    test('Mode B / Mode C 提示词单真源纯化：长度充足、无裸章节号且消除双写冗余', async () => {
        const proposalSys = await loadProposalSystemPrompt();
        const modeCSys = await loadModeCSystemPrompt();
        const proposalFile = await readFile(
            new URL('../packages/dsh-plugin/assets/ai-proposal-system.md', import.meta.url),
            'utf8',
        );
        const modeCFile = await readFile(
            new URL('../packages/dsh-plugin/assets/ai-mode-c-system.md', import.meta.url),
            'utf8',
        );
        assert.ok(proposalSys.length > 100);
        assert.ok(modeCSys.length > 100);
        assert.doesNotMatch(proposalFile, /§\d/);
        assert.doesNotMatch(modeCFile, /§\d/);
        assert.match(proposalFile, /严禁手工改写 `review\.md`/);

        const meta = makeBaseMeta();
        const candidate = {
            id: '2026-11/math-bug',
            month: '2026-11',
            slug: 'math-bug',
            dirPath: '/repo/.ai-review/2026-11/math-bug',
            reviewPath: '/repo/.ai-review/2026-11/math-bug/review.md',
            meta,
            body: '',
            sections: {
                problem: '',
                rootCause: '',
                solution: '',
                humanJudgment: '',
                evidence: '',
                history: '',
            },
            humanJudgment: [],
            humanJudgmentDeclared: false,
        };
        const modeBHeadless = buildModeBPrompt({
            candidate,
            option: meta.options[0],
            patchEntry: meta.patches[0],
            patchText: patchFixture(),
            targetBase: 'base-v2',
            vcsType: 'git',
            intent: 'revise',
            mode: 'headless',
        });
        assert.match(modeBHeadless, /003\.patch/);
        assert.match(modeBHeadless, /严禁手工改写/);
        assert.doesNotMatch(modeBHeadless, /保持固定顶层键序/);

        const modeBManual = buildModeBPrompt({
            candidate,
            option: meta.options[0],
            patchEntry: meta.patches[0],
            patchText: patchFixture(),
            targetBase: 'base-v2',
            vcsType: 'git',
            intent: 'rebase',
            mode: 'manual',
        });
        assert.match(modeBManual, /mode-b-meta\.json/);
        assert.match(modeBManual, /\/candidate\/finalize/);

        const modeCUser = buildModeCPrompt({
            candidate,
            option: meta.options[0],
            patchEntry: meta.patches[0],
            patchText: patchFixture(),
            approvedPatchPaths: ['src/math.js'],
            targetBase: 'base-v2',
            conflictMessage: 'CONFLICT in src/math.js',
            vcsType: 'git',
            repoRoot: '/repo',
        });
        assert.match(modeCUser, /CONFLICT in src\/math\.js/);
        assert.doesNotMatch(modeCUser, /## 要求与输出格式/);
    });
});
