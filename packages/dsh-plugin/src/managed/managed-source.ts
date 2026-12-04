/**
 * 托管快照固定源（Git HEAD / SVN 远端固定 revision）：
 * 全链路透传 `AbortSignal`，支持节点停机或快照超时即时中止 SVN/Git 子进程。
 */

import { createHash } from 'node:crypto';
import { runProcess, runProcessBuffer } from '../host/runtime/shell.js';
import {
    GitHeadCandidateSource,
    SvnBaseCandidateSource,
    type SharedCandidateSource,
} from '../host/store/shared-facts.js';

export class SvnRevisionSource extends SvnBaseCandidateSource {
    constructor(
        private readonly cwd: string,
        private readonly url: string,
        private readonly revision: string,
        private readonly signal?: AbortSignal,
    ) {
        super(cwd);
    }

    override async snapshotId(): Promise<string> {
        return `${this.url}@${this.revision}`;
    }

    private async remote(
        operation: 'list' | 'cat',
        relative: string,
        recursive = false,
    ): Promise<string | null> {
        const url = `${this.url}/${relative.split('/').map(encodeURIComponent).join('/')}@${this.revision}`;
        const result = await runProcess(
            'svn',
            [
                '--non-interactive',
                operation,
                '-r',
                this.revision,
                ...(recursive ? ['-R'] : []),
                '--',
                url,
            ],
            {
                cwd: this.cwd,
                timeoutMs: 180000,
                maxBytes: 16 * 1024 * 1024,
                killTreeOnExit: true,
                ...(this.signal ? { signal: this.signal } : {}),
            },
        );
        if (result.processTreeStopped === false) {
            throw new Error(`读取 SVN 固定版本进程树未确认停止：${relative}`);
        }
        if (result.code === 0) return result.stdout;
        if (/E160013|W160013|E200009/.test(result.stderr)) return null;
        throw new Error(`读取 SVN 固定版本失败：${result.stderr.trim()}`);
    }

    private async remoteBytes(relative: string): Promise<Buffer | null> {
        const url = `${this.url}/${relative.split('/').map(encodeURIComponent).join('/')}@${this.revision}`;
        const result = await runProcessBuffer(
            'svn',
            ['--non-interactive', 'cat', '-r', this.revision, '--', url],
            {
                cwd: this.cwd,
                timeoutMs: 180_000,
                maxBytes: 16 * 1024 * 1024,
                killTreeOnExit: true,
                ...(this.signal ? { signal: this.signal } : {}),
            },
        );
        if (result.processTreeStopped === false) {
            throw new Error(`读取 SVN 固定版本字节进程树未确认停止：${relative}`);
        }
        if (result.timedOut) throw new Error(`读取 SVN 固定版本字节超时：${relative}`);
        if (result.overflowed) throw new Error(`SVN 文件超过大小限制：${relative}`);
        if (result.error) throw new Error(result.error);
        if (result.code === 0) return result.stdout;
        if (/E160013|W160013|E200009/.test(result.stderr)) return null;
        throw new Error(`读取 SVN 固定版本失败：${result.stderr.trim()}`);
    }

    override async listCandidateDirs(): Promise<string[]> {
        const listing = await this.remote('list', '.ai-review', true);
        return [
            ...new Set(
                (listing ?? '').split(/\r?\n/).flatMap((line) => {
                    const match = /^(\d{4}-\d{2}\/[^/]+)\/review\.md$/.exec(line.trim());
                    return match?.[1] ? [match[1]] : [];
                }),
            ),
        ];
    }

    override async listTopLevelReviewEntries(): Promise<string[]> {
        const listing = await this.remote('list', '.ai-review', false);
        return (listing ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim().replace(/\/$/, ''))
            .filter(Boolean)
            .sort();
    }

    override async listDirEntries(month: string, slug: string): Promise<string[] | null> {
        const result = await this.remote('list', `.ai-review/${month}/${slug}`);
        return result === null
            ? null
            : result
                  .split(/\r?\n/)
                  .map((line) => line.trim().replace(/\/$/, ''))
                  .filter(Boolean);
    }

    override readReviewText(month: string, slug: string) {
        return this.remote('cat', `.ai-review/${month}/${slug}/review.md`);
    }

    override readPatchBytes(month: string, slug: string, name: string) {
        return this.remoteBytes(`.ai-review/${month}/${slug}/${name}`);
    }

    override async readPatchText(month: string, slug: string, name: string) {
        const bytes = await this.readPatchBytes(month, slug, name);
        return bytes === null ? null : bytes.toString('utf8');
    }

    override readReviewersText() {
        return this.remote('cat', '.ai-review/reviewers.yml');
    }

    override readAuditText(name: string) {
        return this.remote('cat', `.ai-review/audits/${name}/audit.md`);
    }

    override async listAuditDirs(): Promise<string[]> {
        return ((await this.remote('list', '.ai-review/audits')) ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim().replace(/\/$/, ''))
            .filter(Boolean);
    }
}

export async function managedSource(
    root: string,
    type: 'git' | 'svn',
    signal?: AbortSignal,
): Promise<{ source: SharedCandidateSource; identity: string }> {
    signal?.throwIfAborted();
    let source: SharedCandidateSource;
    if (type === 'git') {
        const pinned = await GitHeadCandidateSource.create(root);
        if (!pinned) throw new Error('Git 仓库尚无共享提交');
        source = pinned;
    } else {
        const run = (args: string[]) =>
            runProcess('svn', ['--non-interactive', ...args], {
                cwd: root,
                timeoutMs: 180000,
                maxBytes: 16 * 1024 * 1024,
                killTreeOnExit: true,
                ...(signal ? { signal } : {}),
            });
        const location = await run(['info', '--show-item', 'url', '.']);
        if (location.code !== 0 || location.processTreeStopped === false) {
            throw new Error('无法读取 SVN 工作副本地址');
        }
        const url = location.stdout.trim();
        const revision = await run(['info', '--show-item', 'revision', `${url}@HEAD`]);
        if (
            revision.code !== 0 ||
            revision.processTreeStopped === false ||
            !/^\d+$/.test(revision.stdout.trim())
        ) {
            throw new Error('无法固定 SVN 远端版本');
        }
        source = new SvnRevisionSource(root, url, revision.stdout.trim(), signal);
    }
    const status = await runProcess(
        type,
        type === 'git'
            ? [
                  '--no-optional-locks',
                  'status',
                  '--porcelain',
                  '--untracked-files=all',
                  '--',
                  '.ai-review',
              ]
            : ['status', '--xml', '.ai-review'],
        {
            cwd: root,
            timeoutMs: 180000,
            maxBytes: 16 * 1024 * 1024,
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        },
    );
    if (status.code !== 0 || status.processTreeStopped === false) {
        throw new Error('无法核验评审工作副本状态');
    }
    const identity = `${await source.snapshotId()}:${createHash('sha256').update(status.stdout).digest('hex')}`;
    return { source, identity };
}
