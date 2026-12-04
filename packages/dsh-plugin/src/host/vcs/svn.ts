/**
 * SVN VCS 适配器：
 * 封装干净工作区检测（含 `.ai-review/.tmp`）、提交探针、严格批准补丁应用与外部影子 Git 预检/导出；
 * 原子提交与逐项核验已抽离至 `vcs/svn-commit.ts`。
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { isAiReviewPath } from '@dsh-review/protocol';
import { buildHunkFallbackDiff, parsePatch } from '../domain/patch.js';
import { runProcess, runProcessBuffer, tailLines, type ProcessResult } from '../runtime/shell.js';
import type {
    ApplyPatchResult,
    ApprovalCommitLookup,
    AuthorStatBucket,
    AuthorStats,
    InterRevisionDiff,
} from '../domain/types.js';
import { deriveSvnApprovalCommit } from './commit-derive.js';
import {
    checkSvnPatchViaShadowGit,
    exportSvnWorkingTreeDiffViaShadowGit,
} from './shadow-git-ops.js';
import { atomicSvnCommit } from './svn-commit.js';
import {
    joinSvnUrl,
    parseSvnLogXml,
    parseSvnStatusXml,
    parseXmlAttributes,
    svnPeg,
} from './svn-xml.js';
import {
    acceptedDirtyPath,
    describeProcess,
    gitBlobHash,
    hasReviewTmpDir,
    REVIEW_TMP_REL,
    reviewTmpDirPath,
    svn,
    svnLocaleEnv,
    svnRepoPathToRelative,
    toRepoRelative,
    VCS_TIMEOUT_MS,
    type ApprovalDeriveInput,
    type ApprovalPatchAttempt,
    type CleanResult,
    type CommitInput,
    type CommitResult,
    type DiffInput,
    type SyncResult,
    type VcsAdapter,
} from './types.js';

const SVN_APPROVAL_PATCH_LIMIT = 8 * 1024 * 1024;

export function svnPatchReportsConflict(output: string): boolean {
    return /^(?:Skipped\b|C[ \t]|.C[ \t]|Summary of conflicts:)/m.test(output);
}

const SVN_PATCH_FUZZ = /^>[ \t]+applied hunk\b[^\r\n]*\bfuzz [1-9]\d*\b/m;

export function classifySvnApprovalPatch(
    result: ProcessResult,
    maxBytes = SVN_APPROVAL_PATCH_LIMIT,
): 'complete' | 'conflict' | 'unknown' {
    if (
        result.timedOut ||
        result.aborted ||
        result.signal ||
        result.error ||
        result.processTreeStopped === false ||
        Buffer.byteLength(result.stdout) >= maxBytes ||
        Buffer.byteLength(result.stderr) >= maxBytes
    ) {
        return 'unknown';
    }
    const output = `${result.stdout}\n${result.stderr}`;
    if (
        svnPatchReportsConflict(output) ||
        SVN_PATCH_FUZZ.test(output) ||
        /^>[ \t].*\balready applied\b/m.test(output)
    ) {
        return 'conflict';
    }
    if (/^>[ \t](?![ \t]*applied hunk\b[^\r\n]*\bwith offset -?\d+[ \t]*\r?$)/m.test(output)) {
        return 'unknown';
    }
    return result.code === 0 && result.stdout.trim() && !result.stderr.trim()
        ? 'complete'
        : 'unknown';
}

const SVN_STATUS_LINE = /^[ ACDIMRX?!~][ CM][ L][ +][ S][ KOTB][ C] /;

export function parseSvnStatusEntries(output: string): { state: string; path: string }[] {
    return output
        .replace(/\r\n/g, '\n')
        .split('\n')
        .filter((line) => line.length > 8 && SVN_STATUS_LINE.test(line))
        .map((line) => ({ state: line.slice(0, 1), path: toRepoRelative(line.slice(8).trim()) }))
        .filter((entry) => entry.path.length > 0);
}

function parseSvnStatus(output: string): string[] {
    return parseSvnStatusEntries(output).map((entry) => entry.path);
}

async function svnApprovalSnapshot(root: string, paths: string[]) {
    const status = await svn(root, [
        'status',
        '--xml',
        '--verbose',
        '--no-ignore',
        '--ignore-externals',
        '--depth',
        'empty',
        '--',
        ...paths.map(svnPeg),
    ]);
    if (
        status.processTreeStopped === false ||
        status.code !== 0 ||
        !/<\/status>\s*$/.test(status.stdout) ||
        Buffer.byteLength(status.stdout) >= SVN_APPROVAL_PATCH_LIMIT
    ) {
        throw new Error(`无法核对 SVN 补丁范围：${describeProcess(status)}`);
    }
    const entries = new Map<string, Record<string, string>>();
    for (const match of status.stdout.matchAll(/<entry\b([^>]*)>([\s\S]*?)<\/entry>/g)) {
        const entryAttrs = parseXmlAttributes(match[1] ?? '');
        const wcMatch = /<wc-status\b([^>]*?)\/?\s*>/i.exec(match[2] ?? '');
        const wcAttrs = wcMatch ? parseXmlAttributes(wcMatch[1] ?? '') : {};
        const sortedEntries = Object.entries(wcAttrs).sort(([left], [right]) =>
            left.localeCompare(right),
        );
        entries.set(toRepoRelative(entryAttrs['path'] ?? ''), Object.fromEntries(sortedEntries));
    }
    const files = await Promise.all(
        paths.map(async (file) => {
            const absolute = path.join(root, file);
            const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
                throw error;
            });
            let contents: string | null = null;
            if (info?.isSymbolicLink()) contents = await readlink(absolute);
            if (info?.isFile()) {
                const hash = createHash('sha256');
                for await (const chunk of createReadStream(absolute)) hash.update(chunk);
                contents = hash.digest('hex');
            }
            return {
                file,
                entry: entries.get(file),
                mode: info?.mode,
                directory: info?.isDirectory(),
                contents,
            };
        }),
    );
    const versioned = files.filter(
        (file) =>
            file.entry &&
            !['unversioned', 'ignored', 'external'].includes(file.entry['item'] ?? ''),
    );
    if (versioned.length === 0) return { files, diff: '' };
    const diff = await svn(root, [
        'diff',
        '--git',
        '--depth',
        'empty',
        '--',
        ...versioned.map((file) => svnPeg(file.file)),
    ]);
    if (
        diff.processTreeStopped === false ||
        diff.code !== 0 ||
        Buffer.byteLength(diff.stdout) >= SVN_APPROVAL_PATCH_LIMIT
    ) {
        throw new Error(`无法核对 SVN 补丁内容与属性：${describeProcess(diff)}`);
    }
    return { files, diff: diff.stdout };
}

/** 展开 SVN 未追踪目录（`?`）内的真实文件路径（对齐 git status -uall 语义），空目录保留目录本身以便拦截。 */
async function expandUntrackedSvnEntry(root: string, rel: string): Promise<string[]> {
    const abs = path.join(root, rel);
    const st = await lstat(abs).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return [rel];
    const files: string[] = [];
    const walk = async (curAbs: string, curRel: string): Promise<void> => {
        const names = (await readdir(curAbs).catch(() => [] as string[])).sort();
        for (const name of names) {
            if (name === '.svn' || name === '.git') continue;
            const childRel = `${curRel}/${name}`;
            if (!acceptedDirtyPath(childRel)) continue;
            const childAbs = path.join(curAbs, name);
            const childStat = await lstat(childAbs).catch(() => null);
            if (!childStat) continue;
            if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
                files.push(childRel);
            } else {
                await walk(childAbs, childRel);
            }
        }
    };
    await walk(abs, rel);
    return files.length > 0 ? files : [rel];
}

export class SvnAdapter implements VcsAdapter {
    readonly type = 'svn' as const;

    constructor(readonly root: string) {}

    async ensureCleanWorkspace(): Promise<CleanResult> {
        const result = await svn(this.root, ['status', '--ignore-externals']);
        if (result.code !== 0 || result.truncated) {
            return {
                clean: false,
                dirtyPaths: [],
                message: `无法完整读取 svn 状态：${describeProcess(result)}`,
            };
        }
        const entries = parseSvnStatusEntries(result.stdout).filter((entry) =>
            acceptedDirtyPath(entry.path),
        );
        const dirtySet = new Set<string>();
        for (const entry of entries) {
            if (entry.state === '?') {
                for (const expanded of await expandUntrackedSvnEntry(this.root, entry.path)) {
                    dirtySet.add(expanded);
                }
            } else {
                dirtySet.add(entry.path);
            }
        }
        if (await hasReviewTmpDir(this.root)) {
            dirtySet.add(REVIEW_TMP_REL);
        }
        const dirtyPaths = [...dirtySet];
        if (dirtyPaths.length === 0) {
            return { clean: true, dirtyPaths, message: '工作区干净（忽略 .ai-review 数据）' };
        }
        return {
            clean: false,
            dirtyPaths,
            message: `工作区存在未提交改动：\n${dirtyPaths.slice(0, 20).join('\n')}${dirtyPaths.length > 20 ? `\n…共 ${String(dirtyPaths.length)} 项` : ''}`,
        };
    }

    async hasUncommittedAiReviewChanges(): Promise<boolean | null> {
        const result = await svn(this.root, ['status', '--', '.ai-review']);
        if (result.code !== 0 || result.truncated) return null;
        return parseSvnStatus(result.stdout).length > 0;
    }

    async getCurrentBase(): Promise<string | null> {
        const result = await svn(this.root, ['info', '--show-item', 'revision']);
        if (result.code !== 0) return null;
        const value = result.stdout.trim();
        return value.length > 0 ? value : null;
    }

    async getSvnUrl(): Promise<string | null> {
        const result = await svn(this.root, ['info', '--show-item', 'url', '--', '.']);
        if (result.code !== 0) return null;
        const value = result.stdout.trim();
        return value.length > 0 ? value : null;
    }

    async getSvnMaxWorkingRevision(): Promise<number | null> {
        const result = await svn(this.root, [
            'status',
            '--xml',
            '--verbose',
            '--ignore-externals',
            '--',
            '.',
        ]);
        if (result.code !== 0 || result.truncated || !/<\/status>\s*$/.test(result.stdout)) {
            return null;
        }
        let maxRev = 0;
        for (const entry of parseSvnStatusXml(result.stdout)) {
            if (!entry.revision) continue;
            const rev = Number(entry.revision);
            if (Number.isSafeInteger(rev) && rev > maxRev) maxRev = rev;
        }
        return maxRev;
    }

    async listSvnRemoteChangesBetween(
        fromRevision: string,
        toRevision: string,
    ): Promise<Array<{ action: string; path: string }> | null> {
        const from = fromRevision.trim();
        const to = toRevision.trim();
        if (!/^\d+$/.test(from) || !/^\d+$/.test(to)) return null;
        const fromNum = Number(from);
        const toNum = Number(to);
        if (!Number.isSafeInteger(fromNum) || !Number.isSafeInteger(toNum) || toNum < fromNum) {
            return null;
        }
        if (fromNum === toNum) return [];
        const result = await svn(this.root, [
            'log',
            '-v',
            '--xml',
            '-r',
            `${String(fromNum + 1)}:${String(toNum)}`,
        ]);
        if (result.code !== 0 || result.truncated) return null;
        const prefix = await svn(this.root, ['info', '--show-item', 'relative-url', '--', '.']);
        if (prefix.code !== 0) return null;
        const items: Array<{ action: string; path: string }> = [];
        for (const entry of parseSvnLogXml(result.stdout)) {
            for (const p of entry.paths) {
                const relative = svnRepoPathToRelative(prefix.stdout, p.path);
                if (relative === null || relative === '.') continue;
                items.push({ action: p.action.toUpperCase(), path: relative });
            }
        }
        return items;
    }

    /** SVN 工作副本根 revision 不随子路径提交前进。未进入版本管理的路径用最近已版本化祖先定位。 */
    async getCommitProbe(paths: string[]): Promise<string | null> {
        let best = 0;
        const visited = new Set<string>();
        for (const raw of paths) {
            let current = toRepoRelative(raw);
            for (;;) {
                const target = current.length > 0 ? current : '.';
                if (visited.has(target)) break;
                visited.add(target);
                const revision = await this.lastChangedRevision(target);
                if (revision !== null) {
                    best = Math.max(best, revision);
                    break;
                }
                if (current.length === 0) break;
                const slash = current.lastIndexOf('/');
                current = slash >= 0 ? current.slice(0, slash) : '';
            }
        }
        return best > 0 ? String(best) : null;
    }

    async readFileAt(revision: string, relPath: string): Promise<string | null> {
        const rev = revision.trim();
        if (!/^\d+$/.test(rev)) return null;
        const target = toRepoRelative(relPath);
        if (target.length === 0) return null;
        const result = await svn(this.root, ['cat', '-r', rev, '--', `${target}@${rev}`]);
        if (result.code === 0 && !result.truncated) return result.stdout;
        if (result.truncated) return null;
        const info = await svn(this.root, ['info', '--show-item', 'url', '--', '.']);
        if (info.code !== 0 || !info.stdout.trim()) return null;
        const remote = await svn(this.root, [
            'cat',
            '-r',
            rev,
            '--',
            joinSvnUrl(info.stdout, target, rev),
        ]);
        return remote.code === 0 && !remote.truncated ? remote.stdout : null;
    }

    async getBlobHashAt(revision: string, relPath: string): Promise<string | null> {
        const rev = revision.trim();
        if (!/^\d+$/.test(rev)) return null;
        const target = toRepoRelative(relPath);
        if (target.length === 0) return null;
        const local = await runProcessBuffer(
            'svn',
            ['--non-interactive', 'cat', '--ignore-keywords', '-r', rev, '--', `${target}@${rev}`],
            {
                cwd: this.root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: SVN_APPROVAL_PATCH_LIMIT,
                env: svnLocaleEnv(),
                killTreeOnExit: true,
                fastLeafProcess: true,
            },
        );
        if (
            local.code === 0 &&
            !local.overflowed &&
            !local.timedOut &&
            !local.aborted &&
            local.processTreeStopped !== false
        ) {
            return gitBlobHash(local.stdout);
        }
        const info = await svn(this.root, ['info', '--show-item', 'url', '--', '.']);
        if (info.code !== 0 || !info.stdout.trim()) return null;
        const remote = await runProcessBuffer(
            'svn',
            [
                '--non-interactive',
                'cat',
                '--ignore-keywords',
                '-r',
                rev,
                '--',
                joinSvnUrl(info.stdout, target, rev),
            ],
            {
                cwd: this.root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: SVN_APPROVAL_PATCH_LIMIT,
                env: svnLocaleEnv(),
                killTreeOnExit: true,
                fastLeafProcess: true,
            },
        );
        if (
            remote.code !== 0 ||
            remote.overflowed ||
            remote.timedOut ||
            remote.aborted ||
            remote.processTreeStopped === false
        ) {
            return null;
        }
        return gitBlobHash(remote.stdout);
    }

    async getRemoteCommitProbe(file: string): Promise<string | null> {
        const info = await svn(this.root, ['info', '--show-item', 'url', '--', '.']);
        if (info.code !== 0 || !info.stdout.trim()) return null;
        const relative = file.trim() === '.' ? '' : toRepoRelative(file);
        const item = relative ? 'last-changed-revision' : 'revision';
        const result = await svn(this.root, [
            'info',
            '-r',
            'HEAD',
            '--show-item',
            item,
            '--',
            joinSvnUrl(info.stdout, relative, 'HEAD'),
        ]);
        const revision = result.stdout.trim();
        return result.code === 0 && /^\d+$/.test(revision) ? revision : null;
    }

    async authorStats(paths: string[], limit = 500): Promise<AuthorStats> {
        const scoped = [
            ...new Set(
                paths
                    .map(toRepoRelative)
                    .filter((item) => item.length > 0 && !isAiReviewPath(item)),
            ),
        ];
        const scope: AuthorStats['scope'] = scoped.length > 0 ? 'tracked' : 'repo';
        const statusResult = await svn(this.root, ['status']);
        const pendingFiles =
            statusResult.code === 0
                ? parseSvnStatus(statusResult.stdout).filter(acceptedDirtyPath).length
                : 0;
        const args = ['log', '--xml', '-l', String(Math.max(1, Math.trunc(limit)))];
        const usable = scoped.filter((item) => !item.startsWith('-')).map(svnPeg);
        if (usable.length > 0) args.push('--', ...usable);
        const logResult = await svn(this.root, args);
        if (logResult.code !== 0) {
            return {
                buckets: [],
                historyCommits: 0,
                pendingFiles,
                diagnostic: describeProcess(logResult).slice(0, 200),
                scope,
            };
        }
        const counts = new Map<string, number>();
        for (const entry of parseSvnLogXml(logResult.stdout)) {
            const key = entry.author.trim() || '(未署名)';
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const buckets: AuthorStatBucket[] = [...counts.entries()]
            .map(([name, commits]) => ({ name, email: '', commits }))
            .sort(
                (left, right) =>
                    right.commits - left.commits || left.name.localeCompare(right.name),
            );
        return {
            buckets,
            historyCommits: buckets.reduce((sum, bucket) => sum + bucket.commits, 0),
            pendingFiles,
            scope,
        };
    }

    /** 日志区间排除起始版本，避免把原基线提交本身的变化计入结果。 */
    async businessChangesBetween(
        fromRevision: string,
        toRevision: string,
    ): Promise<string[] | null> {
        const from = fromRevision.trim();
        const to = toRevision.trim();
        if (!/^\d+$/.test(from) || !/^\d+$/.test(to)) return null;
        const fromNumber = Number(from);
        const toNumber = Number(to);
        if (!Number.isSafeInteger(fromNumber) || !Number.isSafeInteger(toNumber)) return null;
        if (fromNumber === toNumber) return [];
        if (toNumber < fromNumber) return null;
        const result = await svn(this.root, [
            'log',
            '-v',
            '--xml',
            '-r',
            `${String(fromNumber + 1)}:${String(toNumber)}`,
        ]);
        if (result.code !== 0 || result.truncated) return null;
        const prefix = await svn(this.root, ['info', '--show-item', 'relative-url', '--', '.']);
        if (prefix.code !== 0 || prefix.truncated) return null;
        const changes = new Set<string>();
        for (const entry of parseSvnLogXml(result.stdout)) {
            for (const p of entry.paths) {
                const action = p.action.toUpperCase();
                if (action === 'M' && p.path.startsWith('svn:')) continue;
                const relative = svnRepoPathToRelative(prefix.stdout, p.path);
                if (relative === null || relative === '.') continue;
                changes.add(relative);
            }
        }
        return [...changes].filter(
            (relative) => !relative.startsWith('.ai-review/') && relative !== '.ai-review',
        );
    }

    private async lastChangedRevision(target: string): Promise<number | null> {
        const result = await svn(this.root, [
            'info',
            '--show-item',
            'last-changed-revision',
            '--',
            svnPeg(target),
        ]);
        if (result.code !== 0) return null;
        const value = result.stdout.trim();
        if (!/^\d+$/.test(value)) return null;
        const revision = Number(value);
        return Number.isSafeInteger(revision) && revision > 0 ? revision : null;
    }

    deriveApprovalCommit(input: ApprovalDeriveInput): Promise<ApprovalCommitLookup> {
        return deriveSvnApprovalCommit(this, input);
    }

    async syncAndGetLatestBase(): Promise<SyncResult> {
        const before = await this.getCurrentBase();
        const update = await svn(this.root, ['update']);
        if (update.timedOut || update.aborted || update.processTreeStopped === false) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: `svn update 超时、中断或进程树未确认停止，基线状态不明：${describeProcess(update)}`,
            };
        }
        if (update.code !== 0) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `同步失败：svn update 失败：${describeProcess(update)}`,
            };
        }
        const base = await this.getCurrentBase();
        if (base === null) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: '同步后无法读取工作副本 revision，基线状态不明',
            };
        }
        return {
            base,
            synced: base !== before,
            message: base === before ? '已是最新基线' : `已同步到 r${String(base)}`,
        };
    }

    async updateToRevision(revision: string): Promise<SyncResult> {
        const before = await this.getCurrentBase();
        const update = await svn(this.root, ['update', '-r', revision]);
        if (update.timedOut || update.aborted || update.processTreeStopped === false) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: `svn update -r ${revision} 超时、中断或进程树未确认停止，基线状态不明：${describeProcess(update)}`,
            };
        }
        if (update.code !== 0) {
            return {
                base: before,
                synced: false,
                failed: true,
                message: `同步失败：svn update -r ${revision} 失败：${describeProcess(update)}`,
            };
        }
        const base = await this.getCurrentBase();
        if (base === null) {
            return {
                base: null,
                synced: false,
                uncertain: true,
                message: `svn update -r ${revision} 后无法读取工作副本 revision，基线状态不明`,
            };
        }
        return {
            base,
            synced: base !== before,
            message: base === before ? `已在 r${String(base)}` : `已推进到 r${String(base)}`,
        };
    }

    async applyPatch(patchPath: string, _threeWay = false): Promise<ApplyPatchResult> {
        if (!existsSync(patchPath)) {
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        }
        const result = await svn(this.root, ['patch', patchPath]);
        if (result.code === 0) {
            return { ok: true, conflict: false, message: '补丁已应用（svn patch）' };
        }
        return { ok: false, conflict: true, message: tailLines(describeProcess(result), 80) };
    }

    /** 复用安全解析判断是否包含裸 svn patch 无法保真的二进制/重命名/复制段（I19）。 */
    private requiresShadowPatch(patchText: string, parsed = parsePatch(patchText)): boolean {
        return parsed.binary || /^(?:rename|copy) (?:from|to) /m.test(patchText);
    }

    async applyPatchForApproval(
        patchPath: string,
        signal?: AbortSignal,
    ): Promise<ApprovalPatchAttempt> {
        const resolvedPatchPath = path.resolve(this.root, patchPath);
        const patchText = await readFile(resolvedPatchPath, 'utf8').catch(() => null);
        if (patchText === null) {
            return {
                ok: false,
                conflict: false,
                workspace: 'untouched',
                message: `无法读取补丁文件：${patchPath}`,
            };
        }
        const parsed = parsePatch(patchText);
        if (this.requiresShadowPatch(patchText, parsed)) {
            return {
                ok: false,
                conflict: false,
                workspace: 'untouched',
                message: '补丁包含二进制、重命名或复制变更，需转交外部影子 Git 完整应用',
            };
        }
        const options = {
            cwd: this.root,
            timeoutMs: VCS_TIMEOUT_MS,
            maxBytes: SVN_APPROVAL_PATCH_LIMIT,
            env: svnLocaleEnv(),
            killTreeOnExit: true,
            ...(signal ? { signal } : {}),
        };
        const check = await runProcess(
            'svn',
            ['--non-interactive', 'patch', '--dry-run', '--', patchPath],
            options,
        );
        if (check.processTreeStopped === false) {
            return {
                ok: false,
                conflict: false,
                workspace: 'unknown',
                message: `svn patch --dry-run 退出后无法确认进程树完全停止，已保留现场：${tailLines(describeProcess(check), 80)}`,
            };
        }
        const checked = classifySvnApprovalPatch(check);
        if (checked !== 'complete') {
            return {
                ok: false,
                conflict: checked === 'conflict',
                workspace: 'untouched',
                message: tailLines(describeProcess(check), 80),
            };
        }
        let paths: string[];
        let before: Awaited<ReturnType<typeof svnApprovalSnapshot>>;
        try {
            const targets = parsed.paths;
            if (
                !targets.length ||
                targets.some(
                    (file) =>
                        file !== toRepoRelative(file) ||
                        file.split('/').some((part) => part === '..' || part === '.') ||
                        /[:\r\n\0]/.test(file),
                )
            ) {
                throw new Error('无法确定 SVN 补丁的工作副本内路径');
            }
            paths = [
                ...new Set(
                    targets.flatMap((file) =>
                        file
                            .split('/')
                            .map((_, index, parts) => parts.slice(0, index + 1).join('/')),
                    ),
                ),
            ];
            before = await svnApprovalSnapshot(this.root, paths);
            if (
                before.diff ||
                before.files.some((file) =>
                    file.entry
                        ? file.entry['item'] !== 'normal' || file.entry['switched'] === 'true'
                        : file.mode !== undefined,
                )
            ) {
                throw new Error('SVN 补丁范围在应用前已发生变化');
            }
        } catch (error) {
            return { ok: false, conflict: false, workspace: 'untouched', message: String(error) };
        }
        const applied = await runProcess(
            'svn',
            ['--non-interactive', 'patch', '--', patchPath],
            options,
        );
        const status = classifySvnApprovalPatch(applied);
        if (status !== 'complete') {
            return {
                ok: false,
                conflict: status === 'conflict',
                workspace: 'unknown',
                message: tailLines(describeProcess(applied), 80),
            };
        }
        try {
            const restore = async (): Promise<void> => {
                const current = await svnApprovalSnapshot(this.root, paths);
                const targets = current.files.filter(
                    (file, index) => JSON.stringify(file) !== JSON.stringify(before.files[index]),
                );
                for (const file of [...targets].sort(
                    (left, right) => right.file.split('/').length - left.file.split('/').length,
                )) {
                    const reverted = await svn(this.root, [
                        'revert',
                        '--depth',
                        'empty',
                        '--',
                        svnPeg(file.file),
                    ]);
                    if (reverted.processTreeStopped === false || reverted.code !== 0) {
                        throw new Error(`无法撤销 ${file.file}：${describeProcess(reverted)}`);
                    }
                    if (
                        before.files.find((entry) => entry.file === file.file)?.mode !==
                            undefined ||
                        file.mode === undefined
                    ) {
                        continue;
                    }
                    const absolute = path.join(this.root, file.file);
                    if (file.directory) await rmdir(absolute);
                    else await rm(absolute, { force: true });
                }
                if (
                    JSON.stringify(await svnApprovalSnapshot(this.root, paths)) !==
                    JSON.stringify(before)
                ) {
                    throw new Error('SVN 补丁范围未恢复到应用前状态');
                }
            };
            return {
                ok: true,
                conflict: false,
                workspace: 'applied',
                message: '补丁已完整应用（svn patch）',
                restore,
            };
        } catch (error) {
            return { ok: false, conflict: false, workspace: 'unknown', message: String(error) };
        }
    }

    async checkPatch(patchPath: string): Promise<ApplyPatchResult> {
        if (!existsSync(patchPath)) {
            return { ok: false, conflict: false, message: `补丁不存在：${patchPath}` };
        }
        const patchText = await readFile(patchPath, 'utf8').catch(() => '');
        const parsed = parsePatch(patchText);
        const requiresShadow = this.requiresShadowPatch(patchText, parsed);
        const wcCheck = await svn(this.root, ['info', '--show-item', 'wc-root', '--', '.']);
        if (wcCheck.code !== 0 || !wcCheck.stdout.trim()) {
            return {
                ok: false,
                conflict: false,
                message: `当前目录不是有效的 SVN 工作副本：${describeProcess(wcCheck)}`,
            };
        }
        const shadowRes = await checkSvnPatchViaShadowGit({
            svnRoot: this.root,
            patchPath,
            patchText,
        });
        if (shadowRes.ok || shadowRes.conflict || requiresShadow || !shadowRes.initFailed) {
            return {
                ok: shadowRes.ok,
                conflict: shadowRes.conflict,
                message: shadowRes.message,
            };
        }
        const check = await runProcess(
            'svn',
            ['--non-interactive', 'patch', '--dry-run', '--', patchPath],
            {
                cwd: this.root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: SVN_APPROVAL_PATCH_LIMIT,
                env: svnLocaleEnv(),
                killTreeOnExit: true,
            },
        );
        const state = classifySvnApprovalPatch(check);
        return {
            ok: state === 'complete',
            conflict: state === 'conflict',
            message: tailLines(describeProcess(check), 80),
        };
    }

    async exportWorkingTreeDiff(base: string, paths: string[]): Promise<string> {
        return exportSvnWorkingTreeDiffViaShadowGit({
            svnRoot: this.root,
            baseRevision: base,
            paths,
        });
    }

    private async revertEntries(includeAiReview: boolean): Promise<void> {
        const status = await svn(this.root, ['status', '--ignore-externals']);
        if (status.code !== 0 || status.truncated) {
            throw new Error(
                `svn status 读取失败，无法还原工作区：${status.truncated ? '输出超过 8 MiB 上限被截断' : describeProcess(status)}`,
            );
        }
        for (const entry of parseSvnStatusEntries(status.stdout)) {
            if (!includeAiReview && !acceptedDirtyPath(entry.path)) continue;
            const absolute = path.isAbsolute(entry.path)
                ? entry.path
                : path.join(this.root, entry.path);
            if (entry.state === '?') {
                await rm(absolute, { force: true, recursive: true });
            } else {
                const reverted = await svn(this.root, ['revert', '-R', '--', svnPeg(entry.path)]);
                if (reverted.code !== 0) {
                    throw new Error(`svn revert ${entry.path} 失败：${describeProcess(reverted)}`);
                }
                if (entry.state === 'A') {
                    await rm(absolute, { force: true, recursive: true });
                }
            }
        }
        const cleanup = await svn(this.root, ['cleanup']);
        if (cleanup.code !== 0) {
            throw new Error(`svn cleanup 失败：${describeProcess(cleanup)}`);
        }
        await rm(reviewTmpDirPath(this.root), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
    }

    async revertBusinessWorkspace(): Promise<void> {
        await this.revertEntries(false);
    }

    async revertAllToPreHead(_preHead: string, includeAiReview: boolean): Promise<void> {
        await this.revertEntries(includeAiReview);
    }

    async computeInterRevisionDiff(input: DiffInput): Promise<InterRevisionDiff> {
        return buildHunkFallbackDiff(
            input.fromRevision,
            input.toRevision,
            input.fromBase,
            input.toBase,
            input.fromPatchText,
            input.toPatchText,
            ['SVN 无三方合并能力，跨基线增量对比按 hunk 级回退展示。'],
        );
    }

    atomicCommit(input: CommitInput): Promise<CommitResult> {
        return atomicSvnCommit(this.root, input);
    }
}
