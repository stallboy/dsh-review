import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditSnapshot, PROMPT_MARKER, summarizeSession } from '../scripts/verify-audit-session.ts';
import { ReviewStore } from '../packages/dsh-plugin/dist/host/store.js';
import { loadReviewers } from '../packages/dsh-plugin/dist/host/reviewers.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const VALIDATOR_CLI = path.join(
    REPO_ROOT,
    'packages',
    'dsh-plugin',
    'dist',
    'host',
    'validate-review-data.js',
);

function validReviewMarkdown() {
    return [
        '---',
        'schema_version: 1',
        'finding_id: hygiene-demo-1',
        'title: "core: 示例问题"',
        'module: core',
        'audit_type: bugfix',
        'issue_kind: confirm',
        'depends_on: null',
        'priority: P2',
        'created_at: "2026-11-27T00:00:00.000Z"',
        'updated_at: "2026-11-27T00:00:00.000Z"',
        'base_revision: "1111111111111111111111111111111111111111"',
        'owner: alice',
        'tags: [hygiene]',
        'status: open',
        'pause: null',
        'verification: null',
        'resolution: null',
        'ticket: null',
        'target_files: [src/a.ts]',
        'record_revision: 1',
        'options: []',
        'patches: []',
        'observations: []',
        'decisions: []',
        'repair_attempts: []',
        'comments: []',
        'human_decisions: []',
        'approval: null',
        'approval_history: []',
        'rejection: null',
        'commit_message: null',
        '---',
        '',
        '# 问题与影响',
        '问题描述',
        '',
        '# 根因',
        '根因说明',
        '',
        '# 当前修复方案',
        '方案说明',
        '',
        '# 需人工判断项',
        '- 无',
        '',
        '# 验证证据',
        '- 待验证',
        '',
        '# 审核记录',
        '- 初始创建',
        '',
    ].join('\n');
}

function validAuditMarkdown(auditId) {
    return [
        '---',
        'schema_version: 1',
        `audit_id: ${auditId}`,
        'created_at: "2026-11-27T12:00:00.000Z"',
        'base_revision: "1111111111111111111111111111111111111111"',
        'scope: "."',
        'trigger: manual',
        'previous_audit: null',
        'issues: []',
        '---',
        '',
        '# 审查覆盖',
        '- 完成全仓只读扫描。',
        '',
    ].join('\n');
}

test('Phase 5B：verify-audit-session.ts 仅识别目录式 audits/<id>/audit.md 与规范候选目录', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase5b-snap-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    await mkdir(path.join(dir, '.ai-review', 'audits', '20261127-100000-repo'), {
        recursive: true,
    });
    await writeFile(
        path.join(dir, '.ai-review', 'audits', '20261127-100000-repo', 'audit.md'),
        '# ok\n',
        'utf8',
    );
    await mkdir(path.join(dir, '.ai-review', 'audits', '20261127-empty-dir'), { recursive: true });
    // 遗留扁平 .md 必须被忽略
    await writeFile(
        path.join(dir, '.ai-review', 'audits', '20261031-legacy.md'),
        '# legacy\n',
        'utf8',
    );

    await mkdir(path.join(dir, '.ai-review', '2026-11', 'valid-issue'), { recursive: true });
    await writeFile(
        path.join(dir, '.ai-review', '2026-11', 'valid-issue', 'review.md'),
        '# issue\n',
        'utf8',
    );
    await mkdir(path.join(dir, '.ai-review', '2026-11', 'missing-review'), { recursive: true });

    const snap = auditSnapshot(dir);
    assert.deepEqual(snap.reports, ['20261127-100000-repo/audit.md']);
    assert.deepEqual(snap.candidates, ['2026-11/valid-issue']);
});

test('Phase 5B：verify-audit-session.ts 识别当前总调度提示词标记且拒绝旧标记', async () => {
    const orchestratorPrompt = await readFile(
        path.join(REPO_ROOT, 'packages', 'dsh-plugin', 'assets', 'audit', 'orchestrator.md'),
        'utf8',
    );
    assert.ok(orchestratorPrompt.includes(PROMPT_MARKER), 'orchestrator.md 必须包含 PROMPT_MARKER');

    const currentSummary = summarizeSession([
        { type: 'user/message', data: { content: [{ type: 'text', text: orchestratorPrompt }] } },
        { type: 'turn/start' },
    ]);
    assert.equal(currentSummary.hasAuditPrompt, true);
    assert.equal(currentSummary.turnStarts, 1);

    const staleSummary = summarizeSession([
        {
            type: 'user/message',
            data: { content: [{ type: 'text', text: '仓库审查任务（独立 DSH 会话）' }] },
        },
        { type: 'turn/start' },
    ]);
    assert.equal(staleSummary.hasAuditPrompt, false);
});

test('Phase 5B：本仓库 .ai-review/ 仅保留合法配置且零遗留旧数据诊断', async () => {
    const store = new ReviewStore(REPO_ROOT);
    const nonCanonical = await store.nonCanonicalReviewEntries();
    assert.deepEqual(nonCanonical, []);

    const reviewers = await loadReviewers(REPO_ROOT);
    assert.ok(
        reviewers && reviewers.defaultOwner.trim().length > 0,
        'reviewers.yml 必须有效且包含 default_owner',
    );

    assert.equal(existsSync(path.join(REPO_ROOT, '.ai-review', '2026-10')), false);
    assert.equal(existsSync(path.join(REPO_ROOT, '.ai-review', '2026-11')), false);
    assert.equal(existsSync(path.join(REPO_ROOT, '.ai-review', 'audits')), false);
});

test('Phase 5B：dsh-review-validate CLI 校验合法 schema_version:1 文件并拒绝缺失必填一级标题的 review.md', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-phase5b-val-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const reviewFile = path.join(dir, '.ai-review', '2026-11', 'hygiene-issue', 'review.md');
    const auditId = '20261127-120000-repo';
    const auditFile = path.join(dir, '.ai-review', 'audits', auditId, 'audit.md');
    await mkdir(path.dirname(reviewFile), { recursive: true });
    await mkdir(path.dirname(auditFile), { recursive: true });
    await writeFile(reviewFile, validReviewMarkdown(), 'utf8');
    await writeFile(auditFile, validAuditMarkdown(auditId), 'utf8');

    const okRun = spawnSync(process.execPath, [VALIDATOR_CLI, reviewFile, auditFile], {
        encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stdout + okRun.stderr);
    const okJson = JSON.parse(okRun.stdout);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.files.length, 2);
    assert.deepEqual(okJson.files[0].errors, []);
    assert.deepEqual(okJson.files[1].errors, []);

    // 缺失 "# 审核记录" 一级标题必须返回 exit 1 并报告错误
    const missingHeading = validReviewMarkdown().replace('# 审核记录\n- 初始创建\n', '');
    await writeFile(reviewFile, missingHeading, 'utf8');
    const failRun = spawnSync(process.execPath, [VALIDATOR_CLI, reviewFile], { encoding: 'utf8' });
    assert.equal(failRun.status, 1, failRun.stdout + failRun.stderr);
    const failJson = JSON.parse(failRun.stdout);
    assert.equal(failJson.ok, false);
    assert.ok(failJson.files[0].errors.some((err) => err.includes('# 审核记录')));
});

test('Phase 5B：孤儿 WSL 门禁脚本已清除且 5 份历史草稿已归档至 docs/archive/', () => {
    for (const removed of [
        'scripts/audit-gate-wsl',
        'scripts/install-audit-gate-wsl.ps1',
        'docs/audit-gate-wsl.md',
        'tests/audit-gate-wsl.test.mjs',
    ]) {
        assert.equal(
            existsSync(path.join(REPO_ROOT, removed)),
            false,
            `应已删除孤儿路径：${removed}`,
        );
    }
    for (const archived of [
        'docs/archive/code.md',
        'docs/archive/dsh_web.md',
        'docs/archive/DEVIATIONS.md',
        'docs/archive/SESSION-STATE.md',
        'docs/archive/harness-review-implementation-gaps.md',
    ]) {
        assert.equal(existsSync(path.join(REPO_ROOT, archived)), true, `应已归档：${archived}`);
    }
});

test('Phase 5B：README.md 与 SPEC_for_human.md 与定稿 SPEC.md 一致且不含过时旧契约声明', async () => {
    const readme = await readFile(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const human = await readFile(path.join(REPO_ROOT, 'SPEC_for_human.md'), 'utf8');
    const combined = `${readme}\n${human}`;

    for (const stale of [
        'audit-gate-wsl',
        '.ai-review/findings/',
        '/archive-stale',
        '/convert',
        '最多三个互斥补丁',
        '批准/放弃后删除',
    ]) {
        assert.equal(combined.includes(stale), false, `文档仍含已废弃旧契约描述：${stale}`);
    }
    assert.ok(readme.includes('schema_version: 1'));
    assert.ok(readme.includes('1–2 个'));
    assert.ok(human.includes('queryAuditHistory'));
    assert.ok(human.includes('影子 Git'));
});
