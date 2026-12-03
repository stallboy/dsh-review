/**
 * 批准阶段基于 Base 的三方合并引擎（SPEC §5.2 / §5.5 步骤 7）：
 * - 原生 Git：临时 GIT_INDEX_FILE + `git read-tree <Base>` + `git apply --cached --binary` + `write-tree` + `commit-tree`
 *   构造临时补丁提交 P_k，随后执行 `git merge --no-commit --no-ff <P_k>`（零整仓检出、不动无关文件时间戳）。
 * - 文本合并回退（SVN 阶段 2B 替换前继续使用，并保留逐 hunk 单元测试接口 `mergeApprovedText`）。
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRepoRelativePath } from './invariants.js';
import { isAiReviewPath, parsePatch } from './patch.js';
import { runProcess, tailLines } from './shell.js';
import {
    describeProcess,
    parseGitPorcelainZ,
    toRepoRelative,
    VCS_TIMEOUT_MS,
} from './vcs-types.js';
import type { ApprovalMergeFile } from './approval-merge-snapshots.js';

const MAX_OUTPUT = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface Edit {
    start: number;
    removed: number;
    next: number;
    added: number;
}

export type ApprovalMergeResult =
    | { status: 'merged'; files: Map<string, Buffer> }
    | { status: 'conflict' | 'unsupported' | 'unavailable'; detail: string };

export type GitBaseMergeResult =
    | { status: 'merged'; changedPaths: string[] }
    | { status: 'conflict'; conflictPaths: string[]; detail: string }
    | { status: 'non_ancestor'; detail: string }
    | { status: 'invalid_base_patch'; detail: string }
    | { status: 'process_tree_not_stopped'; detail: string }
    | { status: 'unavailable'; detail: string };

/** 检测补丁是否使用 -p1 剥离层（兼容缺少 `diff --git` 头的标准 Unified Diff）。 */
export function detectPatchStrip(patchText: string): '-p1' | '-p0' {
    if (/^diff --git /m.test(patchText)) return '-p1';
    if (/^Index: /m.test(patchText)) return '-p0';
    const rawLines = patchText.replace(/\r\n/g, '\n').split('\n');
    let sawHeader = false;
    let sawAB = false;
    for (const line of rawLines) {
        if (line.startsWith('--- ') || line.startsWith('+++ ')) {
            const raw = line.slice(4).split('\t')[0]?.trim() ?? '';
            if (!raw || raw === '/dev/null') continue;
            sawHeader = true;
            const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
            if (line.startsWith('--- ')) {
                if (!unquoted.startsWith('a/')) return '-p0';
                sawAB = true;
            } else {
                if (!unquoted.startsWith('b/')) return '-p0';
                sawAB = true;
            }
        }
    }
    return sawHeader && sawAB ? '-p1' : '-p0';
}

/** 检出工作区文本中残留的标准 Git 合并冲突标记（含 diff3 及 CRLF 无标签形态）。 */
export function hasConflictMarkers(content: Buffer): boolean {
    if (content.includes(0)) return false;
    const text = content.toString('utf8');
    return /^<{7}(?: [^\r\n]+)?\r?\n[\s\S]*?^={7}\r?\n[\s\S]*?^>{7}(?: [^\r\n]+)?\r?$/m.test(text);
}

/**
 * 原生 Git 基于 Base 的临时索引三方合并：
 * 1. 先以 `git merge-base --is-ancestor <Base> <preHead>` 核验祖先链（非祖先/浅克隆返 non_ancestor）；
 * 2. 借助临时 `GIT_INDEX_FILE` + `git read-tree <Base>` + `git apply --cached --binary` + `write-tree` + `commit-tree`
 *    构造临时补丁提交 P_k（连自身 Base 都无法应用则返 invalid_base_patch）；
 * 3. 执行 `git merge --no-commit --no-ff <P_k>`：
 *    - 干净合并：核验变更非空、路径 ⊆ approvedPatchPaths 且无冲突标记，保留已合并索引/工作区并清理 MERGE_HEAD/MERGE_MSG/MERGE_MODE；
 *    - 真实冲突：保留工作区标准冲突标记与 MERGE_HEAD，供后续 Mode C 或 PATCH_CONFLICT 处置。
 */
export async function gitMergePatchFromBase(params: {
    root: string;
    baseRevision: string;
    preHead: string;
    patchBytes: Buffer;
    patchText: string;
    approvedPatchPaths: readonly string[];
    signal?: AbortSignal;
}): Promise<GitBaseMergeResult> {
    const { root, baseRevision, preHead, patchBytes, patchText, approvedPatchPaths, signal } =
        params;
    const base = baseRevision.trim();
    const head = preHead.trim();
    if (!/^[0-9a-f]{4,64}$/i.test(base) || !/^[0-9a-f]{4,64}$/i.test(head)) {
        return {
            status: 'non_ancestor',
            detail: `无效的 Git 基线标识（base=${base}，head=${head}）`,
        };
    }

    const timeout = AbortSignal.timeout(VCS_TIMEOUT_MS);
    const opSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const runGit = (args: string[], opts?: { cwd?: string; env?: Record<string, string> }) =>
        runProcess(
            'git',
            ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
            {
                cwd: opts?.cwd ?? root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                env: { LC_ALL: 'C', ...(opts?.env ?? {}) },
                killTreeOnExit: true,
                signal: opSignal,
            },
        );

    const ancestor = await runGit(['merge-base', '--is-ancestor', base, head]);
    if (ancestor.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '核验 Base 祖先链退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (ancestor.aborted || ancestor.timedOut) {
        return {
            status: 'unavailable',
            detail: `核验 Base 祖先链中断或超时：${describeProcess(ancestor)}`,
        };
    }
    if (ancestor.code !== 0) {
        return {
            status: 'non_ancestor',
            detail: `补丁基准 ${base.slice(0, 12)} 不是当前基线 ${head.slice(0, 12)} 的祖先（或受浅克隆限制不可达）`,
        };
    }

    const gitDirRes = await runGit(['rev-parse', '--git-dir']);
    if (gitDirRes.processTreeStopped === false) {
        return {
            status: 'process_tree_not_stopped',
            detail: '定位 Git 目录退出后无法确认进程树完全停止，已保留现场',
        };
    }
    if (gitDirRes.code !== 0 || !gitDirRes.stdout.trim()) {
        return {
            status: 'unavailable',
            detail: `无法定位 Git 目录：${describeProcess(gitDirRes)}`,
        };
    }
    const gitDir = path.resolve(root, gitDirRes.stdout.trim());

    const scratch = await mkdtemp(path.join(tmpdir(), 'dcr-git-base-merge-'));
    try {
        const tempIndex = path.join(scratch, 'index');
        const tempPatchFile = path.join(scratch, 'reviewed.patch');
        await writeFile(tempPatchFile, patchBytes);

        const tempEnv: Record<string, string> = {
            GIT_DIR: gitDir,
            GIT_INDEX_FILE: tempIndex,
            GIT_AUTHOR_NAME: 'dsh-review',
            GIT_AUTHOR_EMAIL: 'dsh-review@local',
            GIT_COMMITTER_NAME: 'dsh-review',
            GIT_COMMITTER_EMAIL: 'dsh-review@local',
        };

        const readTree = await runGit(['read-tree', base], { cwd: scratch, env: tempEnv });
        if (readTree.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '加载 Base 临时索引退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (readTree.aborted || readTree.timedOut) {
            return {
                status: 'unavailable',
                detail: `加载 Base 临时索引中断或超时：${describeProcess(readTree)}`,
            };
        }
        if (readTree.code !== 0) {
            return {
                status: 'unavailable',
                detail: `无法加载 Base(${base.slice(0, 12)}) 到临时索引：${describeProcess(readTree)}`,
            };
        }

        const strip = detectPatchStrip(patchText);
        // 显式关闭空白自动改写与误报错，防止用户全局 apply.whitespace 篡改或拒收已审核补丁。
        const applied = await runGit(
            [
                '-c',
                'apply.whitespace=nowarn',
                'apply',
                '--cached',
                strip,
                '--binary',
                '--',
                tempPatchFile,
            ],
            { cwd: scratch, env: tempEnv },
        );
        if (applied.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '在 Base 临时索引应用补丁退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (applied.aborted || applied.timedOut) {
            return {
                status: 'unavailable',
                detail: `在 Base 临时索引应用补丁中断或超时：${describeProcess(applied)}`,
            };
        }
        if (applied.code !== 0) {
            return {
                status: 'invalid_base_patch',
                detail: `补丁无法在其声明的 Base(${base.slice(0, 12)}) 上严格应用：${tailLines(describeProcess(applied), 40)}`,
            };
        }

        const treeRes = await runGit(['write-tree'], { cwd: scratch, env: tempEnv });
        if (treeRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '写出临时补丁树退出后无法确认进程树完全停止，已保留现场',
            };
        }
        const treeOid = treeRes.stdout.trim();
        if (treeRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(treeOid)) {
            return {
                status: 'unavailable',
                detail: `无法写出临时补丁树：${describeProcess(treeRes)}`,
            };
        }

        const diffTree = await runGit(['diff-tree', '-r', '--name-only', '-z', base, treeOid], {
            cwd: scratch,
            env: tempEnv,
        });
        if (diffTree.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '核对临时补丁树差异退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (diffTree.code !== 0) {
            return {
                status: 'unavailable',
                detail: `无法核对临时补丁树差异：${describeProcess(diffTree)}`,
            };
        }
        const allowedSet = new Set(approvedPatchPaths.map(toRepoRelative));
        const pkChanged = diffTree.stdout
            .split('\0')
            .map((s) => toRepoRelative(s))
            .filter(Boolean);
        if (
            pkChanged.length === 0 ||
            pkChanged.some((p) => !allowedSet.has(p) || isAiReviewPath(p))
        ) {
            return {
                status: 'invalid_base_patch',
                detail: `补丁在 Base 上产生的变更集为空或超出获批补丁范围：${pkChanged.join(', ') || '(空)'}`,
            };
        }

        const commitRes = await runGit(
            ['commit-tree', treeOid, '-p', base, '-m', 'dsh-review temp patch commit'],
            {
                cwd: scratch,
                env: tempEnv,
            },
        );
        if (commitRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '构造临时补丁提交退出后无法确认进程树完全停止，已保留现场',
            };
        }
        const pkOid = commitRes.stdout.trim();
        if (commitRes.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(pkOid)) {
            return {
                status: 'unavailable',
                detail: `无法构造临时补丁提交 P_k：${describeProcess(commitRes)}`,
            };
        }

        // 禁用 rerere 防止旧冲突缓存绕过冲突检测与门禁；开启进程树清理确保超时/取消后无后台残留。
        const mergeRes = await runProcess(
            'git',
            [
                '--no-optional-locks',
                '-c',
                'core.quotepath=false',
                '-c',
                'color.ui=false',
                '-c',
                'rerere.enabled=false',
                'merge',
                '--no-commit',
                '--no-ff',
                pkOid,
            ],
            {
                cwd: root,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                env: { LC_ALL: 'C' },
                killTreeOnExit: true,
                signal: opSignal,
            },
        );
        if (mergeRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: 'Git 原生三方合并退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (mergeRes.aborted || mergeRes.timedOut) {
            return {
                status: 'unavailable',
                detail: `Git 原生三方合并中断或超时：${describeProcess(mergeRes)}`,
            };
        }

        if (mergeRes.code === 0) {
            const statusRes = await runGit([
                'status',
                '--porcelain=v1',
                '-z',
                '--untracked-files=all',
            ]);
            if (statusRes.processTreeStopped === false) {
                return {
                    status: 'process_tree_not_stopped',
                    detail: '合并后读取工作区状态退出后无法确认进程树完全停止，已保留现场',
                };
            }
            if (statusRes.code !== 0 || statusRes.truncated) {
                return {
                    status: 'unavailable',
                    detail: `合并后无法读取完整工作区状态：${describeProcess(statusRes)}`,
                };
            }
            const changedPaths = parseGitPorcelainZ(statusRes.stdout).filter(
                (p) => !isAiReviewPath(p),
            );
            const aiTouched = parseGitPorcelainZ(statusRes.stdout).some(isAiReviewPath);
            if (aiTouched) {
                return { status: 'unavailable', detail: '三方合并意外触及 .ai-review/ 路径' };
            }
            if (changedPaths.length === 0) {
                return {
                    status: 'conflict',
                    conflictPaths: [],
                    detail: '三方合并结果为空（补丁改动可能已在当前基线生效）',
                };
            }
            const outOfScope = changedPaths.filter((p) => !allowedSet.has(p));
            if (outOfScope.length > 0) {
                return {
                    status: 'unavailable',
                    detail: `三方合并产生范围外文件修改：${outOfScope.join(', ')}`,
                };
            }
            for (const rel of changedPaths) {
                const abs = path.join(root, rel);
                if (!existsSync(abs)) continue;
                const buf = await readFile(abs).catch(() => null);
                if (buf && hasConflictMarkers(buf)) {
                    return {
                        status: 'conflict',
                        conflictPaths: [rel],
                        detail: `合并结果残留冲突标记：${rel}`,
                    };
                }
            }
            // 清理 MERGE_HEAD / MERGE_MSG / MERGE_MODE 使后续门禁与落地提交保持单父线性状态
            const markerPaths = await runGit([
                'rev-parse',
                '--git-path',
                'MERGE_HEAD',
                '--git-path',
                'MERGE_MSG',
                '--git-path',
                'MERGE_MODE',
            ]);
            if (markerPaths.processTreeStopped === false) {
                return {
                    status: 'process_tree_not_stopped',
                    detail: '清理合并状态路径查询退出后无法确认进程树完全停止，已保留现场',
                };
            }
            if (markerPaths.code === 0) {
                for (const line of markerPaths.stdout.trimEnd().split(/\r?\n/)) {
                    const trimmed = line.trim();
                    if (trimmed)
                        await rm(path.resolve(root, trimmed), { force: true }).catch(
                            () => undefined,
                        );
                }
            }
            return { status: 'merged', changedPaths };
        }

        const unmergedRes = await runGit(['ls-files', '-u', '-z']);
        if (unmergedRes.processTreeStopped === false) {
            return {
                status: 'process_tree_not_stopped',
                detail: '读取冲突索引退出后无法确认进程树完全停止，已保留现场',
            };
        }
        if (unmergedRes.code !== 0 || unmergedRes.truncated) {
            return {
                status: 'unavailable',
                detail: `读取合并冲突索引失败：${unmergedRes.truncated ? '输出超过 8 MiB 上限被截断' : tailLines(describeProcess(unmergedRes), 80)}`,
            };
        }
        const conflictPaths = [
            ...new Set(
                unmergedRes.stdout
                    .split('\0')
                    .map((record) => {
                        const tab = record.indexOf('\t');
                        return tab >= 0 ? toRepoRelative(record.slice(tab + 1)) : '';
                    })
                    .filter(Boolean),
            ),
        ];
        if (conflictPaths.length > 0) {
            return {
                status: 'conflict',
                conflictPaths,
                detail: tailLines(describeProcess(mergeRes), 80),
            };
        }
        return {
            status: 'unavailable',
            detail: `Git 三方合并未完成且未检出标准冲突标记：${tailLines(describeProcess(mergeRes), 80)}`,
        };
    } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }).catch(
            () => undefined,
        );
    }
}

export function supportedApprovalMergePatch(text: string): boolean {
    const parsed = parsePatch(text);
    return (
        !parsed.binary &&
        parsed.paths.length > 0 &&
        !/^(?:new file mode |deleted file mode |old mode |new mode |rename (?:from|to) |copy (?:from|to) |Property changes on:|(?:---|\+\+\+) \/dev\/null)/m.test(
            text,
        ) &&
        parsed.paths.every(
            (file) =>
                isRepoRelativePath(file) &&
                !/[:\\\r\n\t\0]/.test(file) &&
                !file
                    .split('/')
                    .some((part) => /^(?:\.git|\.svn|\.gitattributes|\.ai-review)$/i.test(part)),
        )
    );
}

function lines(buffer: Buffer): string[] {
    return decoder.decode(buffer).match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function sameLines(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((line, index) => line === b[index]);
}

function uniquelyAt(source: string[], sequence: string[], expected: number): boolean {
    if (!sequence.length || !sequence.every((line, offset) => source[expected + offset] === line))
        return false;
    const anchor = sequence[0];
    for (
        let index = source.indexOf(anchor!);
        index !== -1;
        index = source.indexOf(anchor!, index + 1)
    ) {
        if (index !== expected && sequence.every((line, offset) => source[index + offset] === line))
            return false;
    }
    return true;
}

function preservesEdit(
    reviewed: Edit,
    delivered: Edit,
    drift: Edit[],
    before: string[],
    current: string[],
    proposed: string[],
    merged: string[],
): boolean {
    const end = reviewed.start + reviewed.removed;
    let left = 0;
    let right = before.length;
    let offset = 0;
    for (const change of drift) {
        const changeEnd = change.start + change.removed;
        if (
            changeEnd <= reviewed.start &&
            !(reviewed.removed === 0 && changeEnd === reviewed.start)
        ) {
            left = changeEnd;
            offset += change.added - change.removed;
        } else if (change.start >= end && !(reviewed.removed === 0 && change.start === end)) {
            right = change.start;
            break;
        } else {
            return false;
        }
    }
    if (
        delivered.start !== reviewed.start + offset ||
        delivered.removed !== reviewed.removed ||
        delivered.added !== reviewed.added ||
        !sameLines(
            before.slice(reviewed.start, end),
            current.slice(delivered.start, delivered.start + delivered.removed),
        ) ||
        !sameLines(
            proposed.slice(reviewed.next, reviewed.next + reviewed.added),
            merged.slice(delivered.next, delivered.next + delivered.added),
        )
    ) {
        return false;
    }
    const start = Math.max(left, reviewed.start - 3);
    const finish = Math.min(right, end + 3);
    const sequence = before.slice(start, finish);
    return uniquelyAt(before, sequence, start) && uniquelyAt(current, sequence, start + offset);
}

export async function mergeApprovedText(
    patch: string,
    files: ApprovalMergeFile[],
    signal?: AbortSignal,
): Promise<ApprovalMergeResult> {
    if (
        Buffer.byteLength(patch) >= MAX_OUTPUT ||
        !supportedApprovalMergePatch(patch) ||
        !files.length
    ) {
        return { status: 'unsupported', detail: '补丁包含首期合并范围之外的文件或操作' };
    }
    const timeout = AbortSignal.timeout(VCS_TIMEOUT_MS);
    const operationSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const directory = await mkdtemp(path.join(tmpdir(), 'dcr-approval-merge-'));
    try {
        const repo = path.join(directory, 'repo');
        const template = path.join(directory, 'template');
        await mkdir(repo);
        await mkdir(template);
        const signature = parsePatch(patch).paths.sort();
        if (
            signature.length !== files.length ||
            !files.every((file) => signature.includes(file.path))
        ) {
            return { status: 'conflict', detail: '已验证快照与补丁路径不一致' };
        }
        const git = (args: string[]) =>
            runProcess('git', args, {
                cwd: repo,
                timeoutMs: VCS_TIMEOUT_MS,
                maxBytes: MAX_OUTPUT,
                inheritEnv: false,
                killTreeOnExit: true,
                env: {
                    PATH: process.env['PATH'] ?? '',
                    ...(process.env['SystemRoot'] ? { SystemRoot: process.env['SystemRoot'] } : {}),
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_CONFIG_GLOBAL: path.join(directory, 'no-config'),
                    GIT_ATTR_NOSYSTEM: '1',
                    LC_ALL: 'C',
                },
                signal: operationSignal,
            });
        const usable = (result: Awaited<ReturnType<typeof git>>) =>
            result.code !== null &&
            !result.timedOut &&
            !result.aborted &&
            !result.error &&
            !result.signal &&
            result.processTreeStopped !== false &&
            Buffer.byteLength(result.stdout) < MAX_OUTPUT &&
            Buffer.byteLength(result.stderr) < MAX_OUTPUT;
        const init = await git(['init', '-q', '--template=' + template]);
        if (!usable(init) || init.code !== 0)
            return { status: 'unavailable', detail: '无法初始化隔离 Git 合并环境' };
        for (const file of files) {
            const abs = path.join(repo, file.path);
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, file.source, { flag: 'wx' });
        }
        const patchFile = path.join(directory, 'reviewed.patch');
        await writeFile(patchFile, patch, 'utf8');
        const strip = detectPatchStrip(patch);
        const applied = await git(['apply', strip, '--', patchFile]);
        if (!usable(applied)) return { status: 'unavailable', detail: '候选源补丁重建命令未完成' };
        if (applied.code !== 0)
            return {
                status: 'conflict',
                detail: '原补丁无法在候选源快照重建：' + applied.stderr.trim(),
            };
        const created = (await readdir(repo, { recursive: true, withFileTypes: true }))
            .filter((entry) => !entry.isDirectory())
            .map((entry) =>
                path
                    .relative(repo, path.join(entry.parentPath, entry.name))
                    .split(path.sep)
                    .join('/'),
            )
            .filter((file) => !file.startsWith('.git/'));
        if (
            created.length !== signature.length ||
            created.some((file) => !signature.includes(file))
        ) {
            return { status: 'conflict', detail: '重建后的业务文件范围与原补丁不一致' };
        }
        const sourcePath = path.join(directory, 'source');
        const targetPath = path.join(directory, 'target');
        const proposedPath = path.join(directory, 'proposed');
        const mergedPath = path.join(directory, 'merged');
        const diff = async (left: string, right: string): Promise<Edit[]> => {
            const result = await git([
                'diff',
                '--no-index',
                '--no-color',
                '--text',
                '--no-ext-diff',
                '--no-indent-heuristic',
                '--diff-algorithm=myers',
                '--unified=0',
                '--',
                left,
                right,
            ]);
            if (!usable(result) || (result.code !== 0 && result.code !== 1))
                throw new Error('无法完整取得合并差异');
            const edits = [
                ...result.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm),
            ].map((match) => {
                const removed = Number(match[2] ?? 1);
                const added = Number(match[4] ?? 1);
                return {
                    start: Number(match[1]) - (removed ? 1 : 0),
                    removed,
                    next: Number(match[3]) - (added ? 1 : 0),
                    added,
                };
            });
            if (result.code === 1 && !edits.length) throw new Error('合并差异缺少可验证的修改位置');
            return edits;
        };
        const output = new Map<string, Buffer>();
        for (const file of files) {
            const proposed = await readFile(path.join(repo, file.path));
            await Promise.all([
                writeFile(sourcePath, file.source),
                writeFile(targetPath, file.target),
                writeFile(proposedPath, proposed),
                writeFile(mergedPath, file.target),
            ]);
            const result = await git(['merge-file', '--', mergedPath, sourcePath, proposedPath]);
            if (!usable(result) || result.code! > 127)
                return { status: 'unavailable', detail: '隔离 Git 合并没有得到完整结果' };
            if (result.code !== 0)
                return { status: 'conflict', detail: '候选与当前目标存在文本冲突：' + file.path };
            const merged = await readFile(mergedPath);
            const [reviewed, delivered, drift] = await Promise.all([
                diff(sourcePath, proposedPath),
                diff(targetPath, mergedPath),
                diff(sourcePath, targetPath),
            ]);
            const [beforeLines, targetLines, proposedLines, mergedLines] = [
                file.source,
                file.target,
                proposed,
                merged,
            ].map(lines);
            if (
                !reviewed.length ||
                reviewed.length !== delivered.length ||
                !reviewed.every((edit, index) =>
                    preservesEdit(
                        edit,
                        delivered[index]!,
                        drift,
                        beforeLines!,
                        targetLines!,
                        proposedLines!,
                        mergedLines!,
                    ),
                )
            ) {
                return {
                    status: 'conflict',
                    detail: '实际修改与已审修改无法唯一对应：' + file.path,
                };
            }
            output.set(file.path, merged);
        }
        return { status: 'merged', files: output };
    } catch (error) {
        return {
            status: 'unavailable',
            detail: error instanceof Error ? error.message : String(error),
        };
    } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    }
}
