import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageCentralWeb } from '../scripts/stage-central-web.ts';
import { testConcurrency } from './helpers.mjs';
import { installArchiveIsolated, resolvePrebuiltArchives, runNpm } from './pack-helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function run(command, args, cwd, env = {}) {
    const result = spawnSync(command, args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120000,
        env: { ...process.env, ...env, NODE_PATH: '', NODE_OPTIONS: '' },
    });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
}

describe('独立包离线安装验证', { concurrency: testConcurrency(2) }, () => {
    test('独立插件包离线安装后可加载宿主、界面和资源，不携带中央应用', async (t) => {
        const { node: pluginArchive } = await resolvePrebuiltArchives(t);
        const directory = await installArchiveIsolated(t, pluginArchive, 'package-install-');
        const help = runNpm('npm exec --offline -- dsh-review-validate --help', directory);
        assert.match(help, /只读检查 Frontmatter/);
        run(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
        import assert from 'node:assert/strict';
        import { execFileSync } from 'node:child_process';
        import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
        import { createRequire } from 'node:module';
        import path from 'node:path';
        const require = createRequire(import.meta.url);
        const plugin = await import('dsh-code-review');
        assert.equal(typeof plugin.apply, 'function');
        const manifest = require('dsh-code-review/package.json');
        assert.equal(manifest.dsh.client.platform, 'web');
        const packageRoot = path.dirname(require.resolve('dsh-code-review/package.json'));
        const { previewAuditPrompt } = await import('./node_modules/dsh-code-review/dist/host/audit/auditor.js');
        const { loadProposalSystemPrompt, loadModeCSystemPrompt } = await import('./node_modules/dsh-code-review/dist/host/runtime/runner.js');
        const { ReviewStore } = await import('./node_modules/dsh-code-review/dist/host/store/index.js');
        const { createVcs } = await import('./node_modules/dsh-code-review/dist/host/vcs/index.js');
        assert.ok((await loadProposalSystemPrompt()).length > 100);
        assert.ok((await loadModeCSystemPrompt()).length > 100);
        assert.match(readFileSync(require.resolve('dsh-code-review/client'), 'utf8'), /__ModuleLoader__/);
        assert.ok(existsSync(require.resolve('dsh-code-review/locale/zh.json')));
        assert.ok(existsSync(require.resolve('dsh-code-review/icon')));
        assert.ok(existsSync(path.join(packageRoot, manifest.dsh.bundle.patch)));
        assert.ok(existsSync(path.join(packageRoot, 'assets/audit/orchestrator.md')));
        assert.ok(existsSync(path.join(packageRoot, 'assets/audit/history-review/SKILL.md')));
        assert.ok(existsSync(path.join(packageRoot, 'assets/audit/scan/SKILL.md')));
        assert.ok(existsSync(path.join(packageRoot, 'assets/audit/verify/SKILL.md')));
        assert.ok(existsSync(path.join(packageRoot, 'assets/audit/patch/SKILL.md')));
        assert.equal(existsSync(path.join(packageRoot, 'apps')), false);
        assert.equal(existsSync('./node_modules/fastify'), false);
        const repo = path.resolve('manual-audit-repo');
        mkdirSync(repo);
        const git = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
        git('init', '-q');
        writeFileSync(path.join(repo, 'README.md'), '# 离线仓库');
        mkdirSync(path.join(repo, '.ai-review'), { recursive: true });
        writeFileSync(path.join(repo, '.ai-review', 'reviewers.yml'), 'default_owner: offline\\nrules: []\\n');
        git('add', 'README.md', '.ai-review/reviewers.yml');
        git('-c', 'user.name=offline', '-c', 'user.email=offline@example.com', 'commit', '-qm', 'baseline');
        const host = './node_modules/dsh-code-review/dist/host/';
        const { ReviewApi } = await import(host + 'api/api.js');
        const { DEFAULT_SETTINGS } = await import(host + 'runtime/settings.js');
        const { GitHeadCandidateSource } = await import(host + 'store/shared-facts.js');
        const preview = await previewAuditPrompt({
            store: new ReviewStore(repo),
            vcs: createVcs('git', repo),
            settings: { ...DEFAULT_SETTINGS, repoRoot: repo, vcsType: 'git', owner: 'offline' },
            owner: 'offline',
            targetPath: '',
            note: '离线保留 {{baseRevision}}',
            mode: 'session',
            source: await GitHeadCandidateSource.create(repo),
        });
        assert.ok(preview.prompt.includes('离线保留 {{baseRevision}}'));
        assert.ok(preview.prompt.length > 200);
        const api = new ReviewApi({
            settings: { ...DEFAULT_SETTINGS, repoRoot: repo, vcsType: 'git', owner: 'offline', runner: 'manual' },
            saveSettings: async next => next,
            statePath: path.resolve('offline-state.json'),
        });
        await api.init();
        const orchestrator = path.join(packageRoot, 'assets/audit/orchestrator.md');
        renameSync(orchestrator, orchestrator + '.missing');
        const failure = await api.invoke({ method: 'POST', path: '/audit', body: {} });
        assert.equal(failure.status, 500);
        const queue = await api.invoke({ method: 'GET', path: '/queue' });
        assert.equal(queue.status, 200);
        assert.equal(queue.body.auditLease, undefined);
    `,
            ],
            directory,
        );
    });

    test('独立中央服务包离线安装后提供 API、Web 静态资源和 CLI', async (t) => {
        // 独立目录验证 stageCentralWeb 会先清理陈旧静态资源，避免污染工作区 apps/server/dist/public/
        const stageTestDir = await mkdtemp(path.join(os.tmpdir(), 'stage-central-web-'));
        t.after(() =>
            rm(stageTestDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }),
        );
        await mkdir(stageTestDir, { recursive: true });
        await writeFile(path.join(stageTestDir, 'obsolete.js'), 'obsolete');
        await stageCentralWeb({
            source: path.join(root, 'apps/web/dist'),
            destination: stageTestDir,
        });
        assert.equal(
            existsSync(path.join(stageTestDir, 'obsolete.js')),
            false,
            'stageCentralWeb 必须清理陈旧静态产物',
        );
        assert.equal(existsSync(path.join(stageTestDir, 'index.html')), true);

        const { central: centralArchive } = await resolvePrebuiltArchives(t);
        const directory = await installArchiveIsolated(t, centralArchive, 'package-install-');
        const manifest = JSON.parse(
            await readFile(
                path.join(directory, 'node_modules/@dsh-review/server/package.json'),
                'utf8',
            ),
        );
        assert.equal(manifest.bin['dsh-review-central'], 'dist/cli.js');
        run(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `
        import assert from 'node:assert/strict';
        import { existsSync } from 'node:fs';
        import { createCentralApp } from './node_modules/@dsh-review/server/dist/app.js';
        const app = await createCentralApp({ dataDir: './data' });
        try {
            assert.equal((await app.inject('/health')).json().service, 'dsh-review-central');
            const page = await app.inject('/');
            assert.equal(page.statusCode, 200);
            const asset = /src="([^"]+\\.js)"/.exec(page.body)?.[1];
            assert.ok(asset);
            assert.equal((await app.inject(asset)).statusCode, 200);
            assert.equal((await app.inject('/projects/test')).statusCode, 200);
            assert.equal((await app.inject('/obsolete.js')).statusCode, 404);
            assert.equal(existsSync('./node_modules/dsh-code-review'), false);
        } finally { await app.close(); }
    `,
            ],
            directory,
        );
        const output = run(
            process.execPath,
            [
                'node_modules/@dsh-review/server/dist/cli.js',
                'user-add',
                '--data-dir',
                './cli-data',
                '--username',
                'package-reviewer',
                '--review-identity',
                '审核者',
            ],
            directory,
            { DSH_REVIEW_PASSWORD: 'isolated-package-password' },
        );
        assert.equal(JSON.parse(output).username, 'package-reviewer');
    });
});
