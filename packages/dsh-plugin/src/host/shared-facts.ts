import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { FilesystemCandidateSource, type CandidateSource } from './store.js';
import { runProcess, runProcessBuffer, type ProcessResult } from './runtime/shell.js';
import { decodeXmlEntities } from './vcs/types.js';

function listWorktreeCandidateDirs(root: string): Promise<string[]> {
    return new FilesystemCandidateSource(root).listCandidateDirs();
}

const VCS_TIMEOUT_MS = 180_000;
const MAX_BYTES = 8 * 1024 * 1024;

async function git(root: string, args: string[]): Promise<ProcessResult> {
    return runProcess(
        'git',
        ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
        { cwd: root, timeoutMs: VCS_TIMEOUT_MS, maxBytes: MAX_BYTES, killTreeOnExit: true },
    );
}

/** 读取二进制精确字节（不做 UTF-8 解码，确保补丁 sha256 与原始字节一致）。 */
async function gitShowBytes(root: string, spec: string): Promise<Buffer | null> {
    const result = await runProcessBuffer('git', ['--no-optional-locks', 'show', spec], {
        cwd: root,
        timeoutMs: VCS_TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        killTreeOnExit: true,
    });
    if (result.processTreeStopped === false)
        throw new Error(`读取共享字节进程树未确认停止：${spec}`);
    if (result.timedOut) throw new Error(`读取共享字节超时：${spec}`);
    if (result.overflowed) throw new Error(`共享文件超出大小上限：${spec}`);
    if (result.error) throw new Error(result.error);
    if (result.code === 0) return result.stdout;
    const diagnostic = result.stderr.trim();
    if (/does not exist|exists on disk, but not in|not in .*snapshot/i.test(diagnostic)) {
        return null;
    }
    throw new Error(`无法读取共享文件 ${spec}：${diagnostic}`);
}

async function svn(root: string, args: string[]): Promise<ProcessResult> {
    return runProcess('svn', ['--non-interactive', ...args], {
        cwd: root,
        timeoutMs: VCS_TIMEOUT_MS,
        maxBytes: MAX_BYTES,
        killTreeOnExit: true,
    });
}

async function svnCatBytes(root: string, revision: string, url: string): Promise<Buffer | null> {
    const result = await runProcessBuffer(
        'svn',
        ['--non-interactive', 'cat', '-r', revision, '--', `${url}@${revision}`],
        {
            cwd: root,
            timeoutMs: VCS_TIMEOUT_MS,
            maxBytes: MAX_BYTES,
            killTreeOnExit: true,
        },
    );
    if (result.processTreeStopped === false)
        throw new Error(`读取 SVN 共享字节进程树未确认停止：${url}`);
    if (result.timedOut) throw new Error(`读取 SVN 共享字节超时：${url}`);
    if (result.overflowed) throw new Error(`SVN 共享文件超出大小上限：${url}`);
    if (result.error) throw new Error(result.error);
    if (result.code === 0) return result.stdout;
    const diagnostic = result.stderr.trim();
    if (/E160013|W160013|E200009|E155010/i.test(diagnostic)) return null;
    throw new Error(`无法读取 SVN 共享文件 ${url}：${diagnostic}`);
}

export interface AuditSnapshotSource {
    listAuditDirs(): Promise<string[]>;
    readAuditText(dirName: string): Promise<string | null>;
}

export interface SharedCandidateSource extends CandidateSource, AuditSnapshotSource {
    snapshotId(): Promise<string | null>;
    readReviewersText(): Promise<string | null>;
    listTopLevelReviewEntries?(): Promise<string[]>;
}

interface ImmutableGitSnapshotCacheEntry {
    reviewTreePromise?: Promise<string[]>;
    readonly blobCache: Map<string, Promise<Buffer | null>>;
}

const MAX_IMMUTABLE_GIT_SNAPSHOT_CACHE = 32;
const immutableGitSnapshotCache = new Map<string, ImmutableGitSnapshotCacheEntry>();

function getImmutableGitSnapshotCache(
    root: string,
    snapshot: string,
): ImmutableGitSnapshotCacheEntry {
    const key = `${root}\0${snapshot}`;
    const existing = immutableGitSnapshotCache.get(key);
    if (existing) {
        // 刷新 LRU 顺序
        immutableGitSnapshotCache.delete(key);
        immutableGitSnapshotCache.set(key, existing);
        return existing;
    }
    const created: ImmutableGitSnapshotCacheEntry = { blobCache: new Map() };
    immutableGitSnapshotCache.set(key, created);
    if (immutableGitSnapshotCache.size > MAX_IMMUTABLE_GIT_SNAPSHOT_CACHE) {
        const oldestKey = immutableGitSnapshotCache.keys().next().value;
        if (oldestKey !== undefined) immutableGitSnapshotCache.delete(oldestKey);
    }
    return created;
}

export class GitHeadCandidateSource implements SharedCandidateSource {
    private readonly immutableCache: ImmutableGitSnapshotCacheEntry;

    private constructor(
        private readonly root: string,
        private readonly snapshot: string,
    ) {
        this.immutableCache = getImmutableGitSnapshotCache(root, snapshot);
    }

    static async create(root: string): Promise<GitHeadCandidateSource | null> {
        const head = await git(root, ['rev-parse', 'HEAD']);
        if (head.code !== 0) return null;
        const snapshot = head.stdout.trim();
        return snapshot ? new GitHeadCandidateSource(root, snapshot) : null;
    }

    async snapshotId(): Promise<string | null> {
        return this.snapshot;
    }

    private reviewTreeFiles(): Promise<string[]> {
        if (!this.immutableCache.reviewTreePromise) {
            this.immutableCache.reviewTreePromise = (async () => {
                const result = await git(this.root, [
                    'ls-tree',
                    '-r',
                    '--name-only',
                    this.snapshot,
                    '--',
                    '.ai-review',
                ]);
                if (result.code !== 0) {
                    throw new Error(`无法读取 .ai-review 树：${result.stderr.trim()}`);
                }
                return result.stdout
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean);
            })().catch((error) => {
                this.immutableCache.reviewTreePromise = undefined;
                throw error;
            });
        }
        return this.immutableCache.reviewTreePromise;
    }

    async listCandidateDirs(): Promise<string[]> {
        const files = await this.reviewTreeFiles();
        const dirs = new Set<string>();
        for (const line of files) {
            const match = /^\.ai-review\/(\d{4}-\d{2})\/([^/]+)\/review\.md$/.exec(line);
            if (match && match[1] && match[2]) dirs.add(`${match[1]}/${match[2]}`);
        }
        return [...dirs];
    }

    async listTopLevelReviewEntries(): Promise<string[]> {
        const names = new Set<string>();
        try {
            const files = await this.reviewTreeFiles();
            for (const line of files) {
                if (line.startsWith('.ai-review/')) {
                    const name = line.slice('.ai-review/'.length).split('/')[0];
                    if (name) names.add(name);
                }
            }
        } catch {}
        try {
            for (const entry of await readdir(path.join(this.root, '.ai-review'))) {
                names.add(entry);
            }
        } catch {}
        return [...names].sort();
    }

    async listDirEntries(month: string, slug: string): Promise<string[] | null> {
        const files = await this.reviewTreeFiles();
        const prefix = `.ai-review/${month}/${slug}/`;
        const entries = new Set<string>();
        for (const line of files) {
            if (!line.startsWith(prefix) || line.length <= prefix.length) continue;
            const child = line.slice(prefix.length).split('/')[0];
            if (child) entries.add(child);
        }
        return entries.size > 0 ? [...entries] : [];
    }

    async readReviewText(month: string, slug: string): Promise<string | null> {
        return this.show(`.ai-review/${month}/${slug}/review.md`);
    }

    async readPatchBytes(month: string, slug: string, patchName: string): Promise<Buffer | null> {
        return this.showBytes(`.ai-review/${month}/${slug}/${patchName}`);
    }

    async readPatchText(month: string, slug: string, patchName: string): Promise<string | null> {
        const bytes = await this.readPatchBytes(month, slug, patchName);
        return bytes === null ? null : bytes.toString('utf8');
    }

    async hasLocalChanges(month: string, slug: string): Promise<boolean> {
        const result = await git(this.root, [
            'status',
            '--porcelain',
            '--',
            `.ai-review/${month}/${slug}`,
        ]);
        if (result.code !== 0) throw new Error(`无法证明候选本地状态：${result.stderr.trim()}`);
        return result.stdout.trim().length > 0;
    }

    async localChangedCandidateIds(): Promise<Set<string> | null> {
        const result = await git(this.root, [
            'status',
            '--porcelain=v1',
            '-z',
            '-uall',
            '--',
            '.ai-review',
        ]);
        if (result.code !== 0) return null;
        const ids = new Set<string>();
        for (const record of result.stdout.split('\0')) {
            if (record.length === 0) continue;
            const pathText = record.length > 3 && record[2] === ' ' ? record.slice(3) : record;
            const match = /^\.ai-review\/(\d{4}-\d{2})\/([^/]+)(?:\/|$)/.exec(pathText);
            if (match) ids.add(`${match[1]}/${match[2]}`);
        }
        return ids;
    }

    async listLocalOnlyDirs(): Promise<string[]> {
        return listWorktreeCandidateDirs(this.root);
    }

    async listAuditDirs(): Promise<string[]> {
        const files = await this.reviewTreeFiles();
        const prefix = '.ai-review/audits/';
        const dirs = new Set<string>();
        for (const line of files) {
            if (!line.startsWith(prefix) || line.length <= prefix.length) continue;
            const name = line.slice(prefix.length).split('/')[0];
            if (name) dirs.add(name);
        }
        return [...dirs];
    }

    async readAuditText(dirName: string): Promise<string | null> {
        return this.show(`.ai-review/audits/${dirName}/audit.md`);
    }

    async readReviewersText(): Promise<string | null> {
        return this.show('.ai-review/reviewers.yml');
    }

    private showBytes(relPath: string): Promise<Buffer | null> {
        const cached = this.immutableCache.blobCache.get(relPath);
        if (cached) return cached;
        const promise = gitShowBytes(this.root, `${this.snapshot}:${relPath}`).catch((error) => {
            this.immutableCache.blobCache.delete(relPath);
            throw error;
        });
        this.immutableCache.blobCache.set(relPath, promise);
        return promise;
    }

    private async show(relPath: string): Promise<string | null> {
        const bytes = await this.showBytes(relPath);
        return bytes === null ? null : bytes.toString('utf8');
    }
}

/** Git 尚未产生有效 HEAD（如 unborn HEAD 或 rev-parse 不可用）时的空共享源：严禁把未提交磁盘文件当成共享事实（SPEC §5.1 / AC-READ-01）。 */
export class GitEmptySharedCandidateSource implements SharedCandidateSource {
    constructor(private readonly root: string) {}

    async snapshotId(): Promise<string | null> {
        return null;
    }

    async listCandidateDirs(): Promise<string[]> {
        return [];
    }

    async listTopLevelReviewEntries(): Promise<string[]> {
        try {
            return (await readdir(path.join(this.root, '.ai-review'))).sort();
        } catch {
            return [];
        }
    }

    async listDirEntries(): Promise<string[] | null> {
        return null;
    }

    async readReviewText(): Promise<string | null> {
        return null;
    }

    async readPatchBytes(): Promise<Buffer | null> {
        return null;
    }

    async readPatchText(): Promise<string | null> {
        return null;
    }

    async hasLocalChanges(): Promise<boolean> {
        return true;
    }

    async localChangedCandidateIds(): Promise<Set<string> | null> {
        return new Set(await listWorktreeCandidateDirs(this.root));
    }

    async listLocalOnlyDirs(): Promise<string[]> {
        return listWorktreeCandidateDirs(this.root);
    }

    async listAuditDirs(): Promise<string[]> {
        return [];
    }

    async readAuditText(): Promise<string | null> {
        return null;
    }

    async readReviewersText(): Promise<string | null> {
        return null;
    }
}

export class SvnBaseCandidateSource implements SharedCandidateSource {
    private snapshot:
        | Promise<{ revision: string; url: string; files: Set<string> } | null>
        | undefined;
    private readonly bytesCache = new Map<string, Promise<Buffer | null>>();

    constructor(private readonly root: string) {}

    async snapshotId(): Promise<string | null> {
        const snapshot = await this.sharedSnapshot();
        return snapshot ? `${snapshot.url}@${snapshot.revision}` : null;
    }

    async listCandidateDirs(): Promise<string[]> {
        const snapshot = await this.sharedSnapshot();
        return [...(snapshot?.files ?? [])].flatMap((file) => {
            const match = /^(\d{4}-\d{2})\/([^/]+)\/review\.md$/.exec(file);
            return match ? [`${match[1]}/${match[2]}`] : [];
        });
    }

    async listTopLevelReviewEntries(): Promise<string[]> {
        const names = new Set<string>();
        const snapshot = await this.sharedSnapshot();
        for (const file of snapshot?.files ?? []) {
            const first = file.split('/')[0];
            if (first) names.add(first);
        }
        try {
            for (const entry of await readdir(path.join(this.root, '.ai-review'))) {
                names.add(entry);
            }
        } catch {}
        return [...names].sort();
    }

    async listDirEntries(month: string, slug: string): Promise<string[] | null> {
        const snapshot = await this.sharedSnapshot();
        const prefix = `${month}/${slug}/`;
        const entries = new Set(
            [...(snapshot?.files ?? [])]
                .filter((file) => file.startsWith(prefix))
                .map((file) => file.slice(prefix.length).split('/')[0] ?? ''),
        );
        return entries.size > 0 ? [...entries] : null;
    }

    async readReviewText(month: string, slug: string): Promise<string | null> {
        return this.readSharedFile(`.ai-review/${month}/${slug}/review.md`);
    }

    async readPatchBytes(month: string, slug: string, patchName: string): Promise<Buffer | null> {
        return this.readSharedBytes(`.ai-review/${month}/${slug}/${patchName}`);
    }

    async readPatchText(month: string, slug: string, patchName: string): Promise<string | null> {
        const bytes = await this.readPatchBytes(month, slug, patchName);
        return bytes === null ? null : bytes.toString('utf8');
    }

    async hasLocalChanges(month: string, slug: string): Promise<boolean> {
        const result = await svn(this.root, ['status', '--xml', `.ai-review/${month}/${slug}`]);
        if (result.code !== 0) throw new Error(`无法证明候选本地状态：${result.stderr.trim()}`);
        return /<entry\b/.test(result.stdout);
    }

    async localChangedCandidateIds(): Promise<Set<string> | null> {
        const result = await svn(this.root, ['status', '--xml', '--', '.ai-review']);
        if (result.code !== 0) return null;
        const ids = new Set<string>();
        for (const entry of result.stdout.matchAll(/<entry\s+path="([^"]+)"/g)) {
            const entryPath = (entry[1] ?? '').replaceAll('\\', '/');
            const match = /(?:^|\/)\.ai-review\/(\d{4}-\d{2})\/([^/]+)(?:\/|$)/.exec(entryPath);
            if (match) ids.add(`${match[1]}/${match[2]}`);
        }
        return ids;
    }

    async listLocalOnlyDirs(): Promise<string[]> {
        return listWorktreeCandidateDirs(this.root);
    }

    async listAuditDirs(): Promise<string[]> {
        const snapshot = await this.sharedSnapshot();
        return [...(snapshot?.files ?? [])].flatMap(
            (file) => /^audits\/([^/]+)\/audit\.md$/.exec(file)?.[1] ?? [],
        );
    }

    async readAuditText(dirName: string): Promise<string | null> {
        return this.readSharedFile(`.ai-review/audits/${dirName}/audit.md`);
    }

    async readReviewersText(): Promise<string | null> {
        return this.readSharedFile('.ai-review/reviewers.yml');
    }

    private readSharedBytes(relPath: string): Promise<Buffer | null> {
        const cached = this.bytesCache.get(relPath);
        if (cached) return cached;
        const promise = this.loadSharedBytes(relPath).catch((error) => {
            this.bytesCache.delete(relPath);
            throw error;
        });
        this.bytesCache.set(relPath, promise);
        return promise;
    }

    private async loadSharedBytes(relPath: string): Promise<Buffer | null> {
        const snapshot = await this.sharedSnapshot();
        if (!snapshot?.files.has(relPath.replace(/^\.ai-review\//, ''))) return null;
        const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '.';
        if (await this.canReadLocalShared(dir, snapshot.revision)) {
            try {
                return await readFile(path.join(this.root, relPath));
            } catch {}
        }
        const url = `${snapshot.url}/${relPath
            .replace(/^\.ai-review\//, '')
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
        return svnCatBytes(this.root, snapshot.revision, url);
    }

    private async readSharedFile(relPath: string): Promise<string | null> {
        const bytes = await this.readSharedBytes(relPath);
        return bytes === null ? null : bytes.toString('utf8');
    }

    private async canReadLocalShared(dir: string, revision: string): Promise<boolean> {
        const status = await svn(this.root, ['status', '--xml', '--', dir]);
        if (status.code !== 0 || /<entry\b/.test(status.stdout)) return false;
        const info = await svn(this.root, ['info', '--xml', '-R', '--', dir]);
        if (info.code !== 0) return false;
        const revisions = [...info.stdout.matchAll(/<entry\b([^>]*)>/g)].map(
            (match) => /\brevision="(\d+)"/.exec(match[1] ?? '')?.[1],
        );
        return revisions.length > 0 && revisions.every((value) => value === revision);
    }

    private sharedSnapshot(): Promise<{
        revision: string;
        url: string;
        files: Set<string>;
    } | null> {
        if (!this.snapshot) {
            this.snapshot = this.captureSnapshot();
        }
        return this.snapshot;
    }

    private async captureSnapshot(): Promise<{
        revision: string;
        url: string;
        files: Set<string>;
    } | null> {
        const info = await svn(this.root, ['info', '--xml', '-R', '--', '.ai-review']);
        if (info.code !== 0) {
            const parent = await svn(this.root, [
                'info',
                '--xml',
                '--depth',
                'immediates',
                '--',
                '.',
            ]);
            const versioned = [...parent.stdout.matchAll(/<entry\b([^>]*)>/g)].some((match) => {
                const entryPath = /\bpath="([^"]+)"/.exec(match[1] ?? '')?.[1] ?? '';
                return path.resolve(this.root, entryPath) === path.join(this.root, '.ai-review');
            });
            if (parent.code === 0 && !versioned) return null;
            throw new Error(`无法读取 .ai-review 版本信息：${info.stderr.trim()}`);
        }
        let latest = 0;
        let url = '';
        for (const match of info.stdout.matchAll(/<entry\b([^>]*)>([\s\S]*?)<\/entry>/g)) {
            const revision = Number(/\brevision="(\d+)"/.exec(match[1] ?? '')?.[1] ?? 0);
            if (
                !Number.isSafeInteger(revision) ||
                revision <= 0 ||
                /<schedule>add<\/schedule>/.test(match[2] ?? '')
            )
                continue;
            latest = Math.max(latest, revision);
            const entryPath = /\bpath="([^"]+)"/.exec(match[1] ?? '')?.[1]?.replaceAll('\\', '/');
            if (entryPath === '.ai-review')
                url = decodeXmlEntities(/<url>([^<]+)<\/url>/.exec(match[2] ?? '')?.[1] ?? '');
        }
        if (!latest || !url) return null;
        const revision = String(latest);
        const list = await svn(this.root, [
            'list',
            '--xml',
            '-R',
            '-r',
            revision,
            '--',
            `${url}@${revision}`,
        ]);
        if (list.code !== 0) throw new Error(`无法读取 .ai-review 共享快照：${list.stderr.trim()}`);
        const files = new Set<string>();
        for (const match of list.stdout.matchAll(/<entry\b([^>]*)>([\s\S]*?)<\/entry>/g)) {
            if (!/\bkind="file"/.test(match[1] ?? '')) continue;
            const rawName = /<name>([^<]+)<\/name>/.exec(match[2] ?? '')?.[1];
            const name = rawName ? decodeXmlEntities(rawName) : undefined;
            if (name) files.add(name);
        }
        return { revision, url, files };
    }
}
