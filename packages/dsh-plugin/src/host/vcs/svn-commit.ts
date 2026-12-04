/**
 * SVN 原子提交引擎（拆分自原 `vcs-svn.ts` 509 行 `atomicCommit`）：
 * - 拆分为 `prepareSvnCommit`、`preVerifySvnCommit`、`postVerifySvnCommit` 与 `restoreSvnPreparation`；
 * - 对 working copy、`-r BASE` 与提交后 `-r <rev>` 均采用批量 `svn proplist --xml --verbose` 降低子进程开销；
 * - 统一使用 `svn-xml.ts` 结构化 XML 解析与 `isSvnOutOfDateStderr` 错误分类。
 */

import { existsSync } from 'node:fs';
import { lstat, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runProcessBuffer } from '../runtime/shell.js';
import {
    isSvnOutOfDateStderr,
    joinSvnUrl,
    parseSvnInfoXml,
    parseSvnLogXml,
    parseSvnProplistXml,
    parseSvnStatusXml,
    svnPeg,
} from './svn-xml.js';
import {
    describeProcess,
    gitBlobHash,
    normalizeCommitPath,
    svn,
    svnLocaleEnv,
    svnRepoPathToRelative,
    VCS_TIMEOUT_MS,
    type CommitInput,
    type CommitResult,
} from './types.js';

const PROPLIST_BATCH_SIZE = 50;

interface SvnCommitEntryState {
    state: string;
    properties: string;
    copied: boolean;
}

function buildCommitStateMap(root: string, xml: string): Map<string, SvnCommitEntryState> {
    const map = new Map<string, SvnCommitEntryState>();
    for (const entry of parseSvnStatusXml(xml)) {
        map.set(normalizeCommitPath(root, entry.path), {
            state: entry.item,
            properties: entry.props,
            copied: entry.copied === true,
        });
    }
    return map;
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        out.push(items.slice(i, i + size));
    }
    return out;
}

/** 批量读取多个本地工作副本路径的属性（空属性条目自动返回空 Map）。 */
async function batchReadLocalProplist(
    root: string,
    targets: readonly string[],
    revision?: 'BASE',
): Promise<
    | { ok: true; map: Map<string, Map<string, string>> }
    | { ok: false; processTreeNotStopped?: boolean; detail: string }
> {
    const result = new Map<string, Map<string, string>>();
    for (const target of targets) {
        result.set(target, new Map());
    }
    if (targets.length === 0) return { ok: true, map: result };

    for (const batch of chunkList(targets, PROPLIST_BATCH_SIZE)) {
        const args = [
            'proplist',
            '--xml',
            '--verbose',
            ...(revision ? ['-r', revision] : []),
            '--depth',
            'empty',
            '--',
            ...batch.map(svnPeg),
        ];
        const res = await svn(root, args);
        if (res.processTreeStopped === false) {
            return {
                ok: false,
                processTreeNotStopped: true,
                detail: `批量读取 SVN 属性退出后无法确认进程树完全停止：${describeProcess(res)}`,
            };
        }
        if (res.code !== 0) {
            return { ok: false, detail: describeProcess(res) };
        }
        for (const item of parseSvnProplistXml(res.stdout)) {
            const rel = normalizeCommitPath(root, item.path);
            result.set(rel, item.properties);
        }
    }
    return { ok: true, map: result };
}

/** 批量读取指定远端版本多个路径的已提交属性。 */
async function batchReadRemoteProplist(
    root: string,
    rootUrl: string,
    revision: string,
    targets: readonly string[],
): Promise<
    | { ok: true; map: Map<string, Map<string, string>> }
    | { ok: false; processTreeNotStopped?: boolean; detail: string }
> {
    const result = new Map<string, Map<string, string>>();
    const urlToRel = new Map<string, string>();
    const decodedUrlToRel = new Map<string, string>();
    for (const target of targets) {
        result.set(target, new Map());
        const encodedUrl = joinSvnUrl(rootUrl, target);
        urlToRel.set(encodedUrl, target);
        try {
            decodedUrlToRel.set(decodeURIComponent(encodedUrl), target);
        } catch {
            decodedUrlToRel.set(encodedUrl, target);
        }
    }
    if (targets.length === 0) return { ok: true, map: result };

    for (const batch of chunkList(targets, PROPLIST_BATCH_SIZE)) {
        const res = await svn(root, [
            'proplist',
            '--xml',
            '--verbose',
            '-r',
            revision,
            '--depth',
            'empty',
            '--',
            ...batch.map((target) => joinSvnUrl(rootUrl, target, revision)),
        ]);
        if (res.processTreeStopped === false) {
            return {
                ok: false,
                processTreeNotStopped: true,
                detail: `核验 SVN 远端提交属性退出后无法确认进程树完全停止：${describeProcess(res)}`,
            };
        }
        if (res.code !== 0) {
            return { ok: false, detail: describeProcess(res) };
        }
        for (const item of parseSvnProplistXml(res.stdout)) {
            const rawUrl = item.path.replace(/\/+$/, '');
            let rel = urlToRel.get(rawUrl);
            if (!rel) {
                try {
                    rel = decodedUrlToRel.get(decodeURIComponent(rawUrl));
                } catch {
                    rel = undefined;
                }
            }
            if (rel) result.set(rel, item.properties);
        }
    }
    return { ok: true, map: result };
}

async function svnContentHash(
    root: string,
    revision: string,
    url: string,
    size: number,
): Promise<string | null> {
    const result = await runProcessBuffer(
        'svn',
        [
            '--non-interactive',
            'cat',
            '--ignore-keywords',
            '-r',
            revision,
            '--',
            `${url}@${revision}`,
        ],
        {
            cwd: root,
            timeoutMs: VCS_TIMEOUT_MS,
            maxBytes: Math.max(8 * 1024 * 1024, size + 65_536),
            env: svnLocaleEnv(),
            killTreeOnExit: true,
            fastLeafProcess: true,
        },
    );
    if (
        result.timedOut ||
        result.aborted ||
        result.overflowed ||
        result.processTreeStopped === false ||
        result.code !== 0
    ) {
        return null;
    }
    if (result.stdout.length !== size) return null;
    return gitBlobHash(result.stdout);
}

interface SvnCommitPrepState {
    root: string;
    paths: string[];
    deletions: string[];
    allowed: string[];
    preparationScopes: string[];
    beforeStates: Map<string, SvnCommitEntryState>;
    syncedExecProps: Map<string, boolean>;
}

async function restoreSvnPreparation(
    prep: SvnCommitPrepState,
    initialErrorOutput: string,
): Promise<string> {
    let errorOutput = initialErrorOutput;
    const current = await svn(prep.root, [
        'status',
        '--xml',
        '--verbose',
        '--ignore-externals',
        '--',
        ...prep.preparationScopes.map(svnPeg),
    ]);
    if (current.code !== 0 || !/<status>[\s\S]*<\/status>\s*$/.test(current.stdout)) {
        return `${errorOutput}\n无法核对本次 SVN 调度以执行恢复：${describeProcess(current)}`;
    }
    const states = buildCommitStateMap(prep.root, current.stdout);
    const affected = [...states].filter(([target]) =>
        prep.allowed.some(
            (item) =>
                target === item || target.startsWith(`${item}/`) || item.startsWith(`${target}/`),
        ),
    );
    const additions = affected
        .filter(
            ([target, entry]) =>
                entry.state === 'added' && prep.beforeStates.get(target)?.state !== 'added',
        )
        .map(([target]) => target)
        .sort((left, right) => right.split('/').length - left.split('/').length);
    const removals = affected
        .filter(
            ([target, entry]) =>
                entry.state === 'deleted' && prep.beforeStates.get(target)?.state !== 'deleted',
        )
        .map(([target]) => target)
        .sort((left, right) => left.split('/').length - right.split('/').length);
    const missing: string[] = [];

    for (const [target, hadExec] of prep.syncedExecProps) {
        const restored = await svn(
            prep.root,
            hadExec
                ? ['propset', 'svn:executable', '*', '--', svnPeg(target)]
                : ['propdel', 'svn:executable', '--', svnPeg(target)],
        );
        if (restored.code !== 0) {
            errorOutput += `\n无法恢复 ${target} 的 svn:executable 属性：${describeProcess(restored)}`;
        }
    }
    for (const target of [...removals, ...additions]) {
        const reverted = await svn(prep.root, ['revert', '--depth', 'empty', '--', svnPeg(target)]);
        if (reverted.code !== 0) {
            errorOutput += `\n无法撤销本次 SVN 调度 ${target}：${describeProcess(reverted)}`;
        } else if (prep.beforeStates.get(target)?.state === 'missing') {
            missing.push(target);
        }
    }
    for (const target of missing) {
        await rm(path.join(prep.root, target), { recursive: true, force: true });
    }
    return errorOutput;
}

async function prepareSvnCommit(
    root: string,
    input: CommitInput,
): Promise<{ ok: true; prep: SvnCommitPrepState } | { ok: false; result: CommitResult }> {
    const paths = [
        ...new Set(
            input.paths
                .filter((item) => item.trim())
                .map((item) => normalizeCommitPath(root, item)),
        ),
    ];
    const deletions = [
        ...new Set((input.deletePaths ?? []).map((item) => normalizeCommitPath(root, item))),
    ];
    const allowed = [...paths, ...deletions];

    const simpleFail = (errorOutput: string, verificationFailed = false): CommitResult => ({
        success: false,
        commitRevision: null,
        outOfDate: false,
        errorOutput,
        ...(verificationFailed ? { verificationFailed: true } : {}),
    });

    if (paths.length === 0) return { ok: false, result: simpleFail('没有指定要提交的路径') };
    if (allowed.some((item) => !item || item === '..' || item.startsWith('../'))) {
        return { ok: false, result: simpleFail('提交路径必须位于工作副本内') };
    }

    const preparationScopes = [...new Set(allowed.map((item) => item.split('/')[0] ?? item))];
    const before = await svn(root, [
        'status',
        '--xml',
        '--verbose',
        '--no-ignore',
        '--ignore-externals',
        '--',
        ...preparationScopes.map(svnPeg),
    ]);
    if (before.code !== 0 || !/<status>[\s\S]*<\/status>\s*$/.test(before.stdout)) {
        return {
            ok: false,
            result: simpleFail(`无法保存完整提交前 SVN 调度：${describeProcess(before)}`),
        };
    }
    const beforeStates = buildCommitStateMap(root, before.stdout);
    for (const deletion of deletions) {
        if (beforeStates.get(deletion)?.state === 'deleted') continue;
        const dirty = [...beforeStates].find(
            ([target, entry]) =>
                (target === deletion || target.startsWith(`${deletion}/`)) &&
                (!['normal', 'missing'].includes(entry.state) ||
                    entry.properties === 'modified' ||
                    entry.copied),
        );
        if (dirty) {
            return {
                ok: false,
                result: simpleFail(`删除路径包含调用前的本地改动，已拒绝提交：${dirty[0]}`),
            };
        }
    }

    const prep: SvnCommitPrepState = {
        root,
        paths,
        deletions,
        allowed,
        preparationScopes,
        beforeStates,
        syncedExecProps: new Map(),
    };

    const rollbackFail = async (
        errorOutput: string,
    ): Promise<{ ok: false; result: CommitResult }> => ({
        ok: false,
        result: simpleFail(await restoreSvnPreparation(prep, errorOutput)),
    });

    for (const deletion of deletions) {
        if (beforeStates.get(deletion)?.state === 'deleted') continue;
        const result = await svn(root, ['delete', '--force', '--', svnPeg(deletion)]);
        if (result.processTreeStopped === false) {
            return {
                ok: false,
                result: simpleFail(
                    `svn delete 退出后无法确认进程树完全停止，已保留现场：${describeProcess(result)}`,
                    true,
                ),
            };
        }
        if (result.code !== 0) {
            const status = await svn(root, [
                'status',
                '--xml',
                '--depth',
                'empty',
                '--',
                svnPeg(deletion),
            ]);
            if (status.code !== 0 || !/item="deleted"/.test(status.stdout)) {
                return rollbackFail(`无法安排删除 ${deletion}：${describeProcess(result)}`);
            }
        }
    }

    const existingAddTargets = paths.filter((target) => existsSync(path.join(root, target)));
    for (let i = 0; i < existingAddTargets.length; i += PROPLIST_BATCH_SIZE) {
        const batch = existingAddTargets.slice(i, i + PROPLIST_BATCH_SIZE);
        const added = await svn(root, ['add', '--force', '--parents', '--', ...batch.map(svnPeg)]);
        if (added.processTreeStopped === false) {
            return {
                ok: false,
                result: simpleFail(
                    `svn add 退出后无法确认进程树完全停止，已保留现场：${describeProcess(added)}`,
                    true,
                ),
            };
        }
        if (added.code !== 0) {
            return rollbackFail(`无法准备提交路径 ${batch[0] ?? ''}：${describeProcess(added)}`);
        }
    }

    // POSIX 环境下按磁盘真实执行位同步已跟踪文件的 svn:executable 属性（AC-APPROVE-01）。
    if (process.platform !== 'win32' && input.verifyEntries) {
        const execCandidates: Array<{ rel: string; diskMode: '100755' | '100644' }> = [];
        for (const expected of input.verifyEntries) {
            if (expected.mode !== '100755' && expected.mode !== '100644') continue;
            const rel = normalizeCommitPath(root, expected.path);
            const diskStat = await lstat(path.join(root, rel)).catch(() => null);
            if (!diskStat || diskStat.isSymbolicLink() || !diskStat.isFile()) continue;
            execCandidates.push({
                rel,
                diskMode: (diskStat.mode & 0o111) !== 0 ? '100755' : '100644',
            });
        }
        if (execCandidates.length > 0) {
            const propsRes = await batchReadLocalProplist(
                root,
                execCandidates.map((c) => c.rel),
            );
            if (propsRes.ok) {
                for (const { rel, diskMode } of execCandidates) {
                    const hasExec = propsRes.map.get(rel)?.has('svn:executable') ?? false;
                    if (diskMode === '100755' && !hasExec) {
                        const setRes = await svn(root, [
                            'propset',
                            'svn:executable',
                            '*',
                            '--',
                            svnPeg(rel),
                        ]);
                        if (setRes.code !== 0) {
                            return rollbackFail(
                                `无法设置 ${rel} 的 svn:executable 属性：${describeProcess(setRes)}`,
                            );
                        }
                        prep.syncedExecProps.set(rel, false);
                    } else if (diskMode === '100644' && hasExec) {
                        const delRes = await svn(root, [
                            'propdel',
                            'svn:executable',
                            '--',
                            svnPeg(rel),
                        ]);
                        if (delRes.code !== 0) {
                            return rollbackFail(
                                `无法移除 ${rel} 的 svn:executable 属性：${describeProcess(delRes)}`,
                            );
                        }
                        prep.syncedExecProps.set(rel, true);
                    }
                }
            }
        }
    }

    return { ok: true, prep };
}

interface VerifiedCommitPlan {
    commitPaths: Set<string>;
    verified: Map<string, NonNullable<CommitInput['verifyEntries']>[number]>;
    verifiedDeletions: Set<string>;
    verifiedSizes: Map<string, number>;
    propertiesBefore: Map<string, Map<string, string>>;
}

async function preVerifySvnCommit(
    prep: SvnCommitPrepState,
    input: CommitInput,
): Promise<{ ok: true; plan: VerifiedCommitPlan } | { ok: false; errorOutput: string }> {
    const status = await svn(prep.root, [
        'status',
        '--xml',
        '--verbose',
        '--ignore-externals',
        '--',
        ...prep.allowed.map(svnPeg),
    ]);
    if (status.code !== 0 || !/<status>[\s\S]*<\/status>\s*$/.test(status.stdout)) {
        return { ok: false, errorOutput: `无法核对完整提交集合：${describeProcess(status)}` };
    }
    const states = buildCommitStateMap(prep.root, status.stdout);
    const verified = new Map(
        (input.verifyEntries ?? []).map((entry) => [
            normalizeCommitPath(prep.root, entry.path),
            entry,
        ]),
    );
    const verifiedDeletions = new Set(
        (input.verifyDeletions ?? []).map((item) => normalizeCommitPath(prep.root, item)),
    );
    const strict = input.verifyEntries !== undefined || input.verifyDeletions !== undefined;
    const commitPaths = new Set<string>();
    const verifiedSizes = new Map<string, number>();
    const propertiesBefore = new Map<string, Map<string, string>>();
    const problems: string[] = [];
    const propCheckTargets: Array<{ target: string; entry: SvnCommitEntryState }> = [];

    for (const [target, entry] of states) {
        if (!prep.allowed.some((item) => target === item || target.startsWith(`${item}/`))) {
            problems.push(`提交集合包含指定路径之外的条目：${target}`);
            continue;
        }
        if (!['normal', 'added', 'modified', 'replaced', 'deleted'].includes(entry.state)) {
            problems.push(`无法证明提交路径状态：${target}（${entry.state}）`);
            continue;
        }
        const changed = entry.state !== 'normal' || entry.properties === 'modified';
        if (changed) commitPaths.add(target);
        if (entry.state === 'deleted') {
            if (strict && !verifiedDeletions.has(target)) {
                problems.push(`删除未列入核对集合：${target}`);
            }
            continue;
        }
        const stats = await lstat(path.join(prep.root, target)).catch(() => null);
        if (!stats || stats.isSymbolicLink()) {
            problems.push(`无法核对普通文件或目录：${target}`);
            continue;
        }
        if (stats.isDirectory()) {
            if (entry.copied) problems.push(`不能证明复制目录的完整提交集合：${target}`);
            if (
                strict &&
                changed &&
                ![...verified.keys(), ...verifiedDeletions].some((item) =>
                    item.startsWith(`${target}/`),
                )
            ) {
                problems.push(`目录未列入核对集合：${target}`);
            }
        } else if (strict && changed && !verified.has(target)) {
            problems.push(`提交条目未列入核对集合：${target}`);
        }
        if (!changed && !verified.has(target)) continue;
        propCheckTargets.push({ target, entry });
    }

    // 批量读取当前属性与 BASE 基线属性，将 O(2N) 次 svn 调用压缩至 O(2) 次。
    const currentPropsBatch = await batchReadLocalProplist(
        prep.root,
        propCheckTargets.map((item) => item.target),
    );
    const nonAddedTargets = propCheckTargets
        .filter((item) => item.entry.state !== 'added')
        .map((item) => item.target);
    const basePropsBatch = await batchReadLocalProplist(prep.root, nonAddedTargets, 'BASE');

    if (!currentPropsBatch.ok) {
        problems.push(`无法批量读取提交属性：${currentPropsBatch.detail}`);
    } else if (!basePropsBatch.ok) {
        problems.push(`无法批量读取基线属性：${basePropsBatch.detail}`);
    } else {
        for (const { target, entry } of propCheckTargets) {
            const currentProperties =
                currentPropsBatch.map.get(target) ?? new Map<string, string>();
            propertiesBefore.set(target, currentProperties);
            const originalProperties =
                entry.state === 'added'
                    ? new Map<string, string>()
                    : (basePropsBatch.map.get(target) ?? new Map<string, string>());
            for (const name of new Set([
                ...currentProperties.keys(),
                ...originalProperties.keys(),
            ])) {
                if (
                    name === 'svn:executable' &&
                    verified.get(target)?.mode &&
                    process.platform !== 'win32'
                ) {
                    continue;
                }
                // AC-APPROVE-MERGE-01：新增二进制文件经 svn add 自动附带 application/octet-stream 不改变内容字节。
                if (
                    entry.state === 'added' &&
                    prep.beforeStates.get(target)?.state !== 'added' &&
                    name === 'svn:mime-type' &&
                    currentProperties.get(name) === 'application/octet-stream' &&
                    !originalProperties.has(name)
                ) {
                    continue;
                }
                if (currentProperties.get(name) !== originalProperties.get(name)) {
                    problems.push(`属性变更未核对：${target}（${name}）`);
                }
            }
        }
    }

    for (const [target, expected] of verified) {
        const entry = states.get(target);
        if (!entry || entry.state === 'deleted') {
            problems.push(`缺少核对条目：${target}`);
            continue;
        }
        const content = await readFile(path.join(prep.root, target)).catch(() => null);
        if (content) verifiedSizes.set(target, content.length);
        const props = propertiesBefore.get(target);
        if (!content || gitBlobHash(content) !== expected.blobHash) {
            problems.push(`提交内容与已审核内容不一致：${target}`);
        }
        const mode = props?.has('svn:executable') ? '100755' : '100644';
        if (process.platform !== 'win32' && expected.mode && mode !== expected.mode) {
            problems.push(`提交模式与已审核模式不一致：${target}`);
        }
        if (props?.has('svn:special')) problems.push(`无法核对 SVN 特殊文件：${target}`);
        if (content && props?.has('svn:eol-style') && content.includes(13)) {
            problems.push(`SVN 换行转换会改变已审核内容：${target}`);
        }
        if (
            content &&
            props?.has('svn:keywords') &&
            /\$[^$\r\n]+:[^$\r\n]*\$/.test(content.toString('utf8'))
        ) {
            problems.push(`SVN 关键词收缩会改变已审核内容：${target}`);
        }
    }
    for (const target of verifiedDeletions) {
        if (states.get(target)?.state !== 'deleted') problems.push(`删除未生效：${target}`);
    }
    if (problems.length > 0) {
        return {
            ok: false,
            errorOutput: `已审核内容与 SVN 提交不一致，已拒绝提交：\n${problems.slice(0, 20).join('\n')}`,
        };
    }
    if (commitPaths.size === 0) return { ok: false, errorOutput: '没有可提交的改动' };

    const uniqueAncestors: string[] = [];
    const seenAncestors = new Set<string>();
    for (const target of [...commitPaths]) {
        let ancestor = path.posix.dirname(target);
        while (ancestor !== '.') {
            if (!seenAncestors.has(ancestor)) {
                seenAncestors.add(ancestor);
                uniqueAncestors.push(ancestor);
            }
            ancestor = path.posix.dirname(ancestor);
        }
    }
    if (uniqueAncestors.length > 0) {
        const ancestorStatus = new Map<string, { item: string; copied: boolean }>();
        for (let i = 0; i < uniqueAncestors.length; i += PROPLIST_BATCH_SIZE) {
            const batch = uniqueAncestors.slice(i, i + PROPLIST_BATCH_SIZE);
            const state = await svn(prep.root, [
                'status',
                '--xml',
                '--depth',
                'empty',
                '--',
                ...batch.map(svnPeg),
            ]);
            if (state.code !== 0) {
                return { ok: false, errorOutput: `无法核对提交祖先：${batch[0] ?? ''}` };
            }
            for (const entry of parseSvnStatusXml(state.stdout)) {
                ancestorStatus.set(normalizeCommitPath(prep.root, entry.path), {
                    item: entry.item,
                    copied: entry.copied === true,
                });
            }
        }
        const addedAncestors: string[] = [];
        for (const ancestor of uniqueAncestors) {
            const info = ancestorStatus.get(ancestor);
            if (!info || info.item !== 'added') continue;
            if (info.copied) {
                return { ok: false, errorOutput: `无法核对新增祖先目录：${ancestor}` };
            }
            addedAncestors.push(ancestor);
        }
        if (addedAncestors.length > 0) {
            for (let i = 0; i < addedAncestors.length; i += PROPLIST_BATCH_SIZE) {
                const batch = addedAncestors.slice(i, i + PROPLIST_BATCH_SIZE);
                const props = await svn(prep.root, [
                    'proplist',
                    '--xml',
                    '--verbose',
                    '--depth',
                    'empty',
                    '--',
                    ...batch.map(svnPeg),
                ]);
                if (props.code !== 0) {
                    return { ok: false, errorOutput: `无法核对新增祖先目录：${batch[0] ?? ''}` };
                }
                const parsedProps = parseSvnProplistXml(props.stdout);
                for (const item of parsedProps) {
                    if (item.properties.size > 0) {
                        return {
                            ok: false,
                            errorOutput: `无法核对新增祖先目录：${normalizeCommitPath(prep.root, item.path)}`,
                        };
                    }
                }
            }
            for (const ancestor of addedAncestors) {
                commitPaths.add(ancestor);
                propertiesBefore.set(ancestor, new Map());
            }
        }
    }

    return {
        ok: true,
        plan: { commitPaths, verified, verifiedDeletions, verifiedSizes, propertiesBefore },
    };
}

async function postVerifySvnCommit(
    root: string,
    rootUrl: string,
    prefix: string,
    revision: string,
    plan: VerifiedCommitPlan,
): Promise<CommitResult> {
    const verifyFail = (errorOutput: string): CommitResult => ({
        success: false,
        commitRevision: revision,
        outOfDate: false,
        verificationFailed: true,
        errorOutput,
    });

    const log = await svn(root, [
        'log',
        '--xml',
        '--verbose',
        '-r',
        revision,
        '--',
        `${rootUrl}@${revision}`,
    ]);
    const actual = new Map<string, string>();
    for (const logEntry of parseSvnLogXml(log.stdout)) {
        for (const p of logEntry.paths) {
            const relative = svnRepoPathToRelative(prefix, p.path);
            if (relative) actual.set(relative, p.action);
        }
    }
    if (
        log.processTreeStopped === false ||
        log.code !== 0 ||
        log.truncated ||
        actual.size !== plan.commitPaths.size ||
        [...plan.commitPaths].some((target) => !actual.has(target))
    ) {
        return verifyFail('SVN 实际提交路径与已核对集合不一致，必须人工恢复');
    }

    const verifiedEntries = [...plan.verified.entries()];
    if (verifiedEntries.length > 0) {
        let mismatchTarget: string | null = null;
        let cursor = 0;
        const workerCount = Math.min(4, verifiedEntries.length);
        await Promise.all(
            Array.from({ length: workerCount }, async () => {
                while (cursor < verifiedEntries.length && mismatchTarget === null) {
                    const current = verifiedEntries[cursor];
                    cursor += 1;
                    if (!current) continue;
                    const [target, entry] = current;
                    const url = joinSvnUrl(rootUrl, target);
                    const actualHash = await svnContentHash(
                        root,
                        revision,
                        url,
                        plan.verifiedSizes.get(target) ?? 0,
                    );
                    if (actualHash !== entry.blobHash && mismatchTarget === null) {
                        mismatchTarget = target;
                    }
                }
            }),
        );
        if (mismatchTarget !== null) {
            return verifyFail(`SVN 实际提交内容与已审核内容不一致：${mismatchTarget}`);
        }
    }

    for (const target of plan.verifiedDeletions) {
        if (actual.get(target) !== 'D') {
            return verifyFail(`SVN 实际提交未删除核对路径：${target}`);
        }
    }

    const committedPropTargets = [...plan.propertiesBefore.keys()].filter((target) =>
        plan.commitPaths.has(target),
    );
    const remoteProps = await batchReadRemoteProplist(
        root,
        rootUrl,
        revision,
        committedPropTargets,
    );
    if (!remoteProps.ok) {
        return verifyFail(`SVN 实际提交属性读取失败：${remoteProps.detail}`);
    }
    for (const target of committedPropTargets) {
        const expectedProps = plan.propertiesBefore.get(target) ?? new Map<string, string>();
        const actualProps = remoteProps.map.get(target) ?? new Map<string, string>();
        if (
            expectedProps.size !== actualProps.size ||
            [...expectedProps].some(([name, value]) => actualProps.get(name) !== value)
        ) {
            return verifyFail(`SVN 实际提交属性与核对属性不一致：${target}`);
        }
    }

    return { success: true, commitRevision: revision, outOfDate: false, errorOutput: '' };
}

export async function atomicSvnCommit(root: string, input: CommitInput): Promise<CommitResult> {
    const prepared = await prepareSvnCommit(root, input);
    if (!prepared.ok) return prepared.result;
    const { prep } = prepared;

    const failBeforeCommit = async (errorOutput: string): Promise<CommitResult> => ({
        success: false,
        commitRevision: null,
        outOfDate: false,
        errorOutput: await restoreSvnPreparation(prep, errorOutput),
    });

    const verified = await preVerifySvnCommit(prep, input);
    if (!verified.ok) return failBeforeCommit(verified.errorOutput);
    const { plan } = verified;

    const infoRes = await svn(root, ['info', '--xml', '--', '.']);
    const rootInfo = infoRes.code === 0 ? parseSvnInfoXml(infoRes.stdout)[0] : undefined;
    if (!rootInfo?.url || !rootInfo.relativeUrl) {
        return failBeforeCommit('无法证明 SVN 提交仓库范围');
    }
    const rootUrl = rootInfo.url.trim().replace(/\/+$/, '');
    const prefix = rootInfo.relativeUrl;

    const commit = await svn(root, [
        'commit',
        '--depth',
        'empty',
        '-m',
        input.message,
        '--',
        ...[...plan.commitPaths].map(svnPeg),
    ]);
    if (commit.processTreeStopped === false) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            verificationFailed: true,
            errorOutput: `svn commit 退出后无法确认进程树完全停止，已保留现场：${describeProcess(commit)}`,
        };
    }
    if (commit.code !== 0) {
        const output = describeProcess(commit);
        // 仅在真实提交后核验失败时置 verificationFailed；非零退出交由 commit-recovery 三分支裁定。
        return {
            success: false,
            commitRevision: null,
            outOfDate: isSvnOutOfDateStderr(output),
            errorOutput: output,
            restorePreparation: async () => {
                const error = await restoreSvnPreparation(prep, '');
                if (error) throw new Error(error.trim());
            },
        };
    }

    const revision = /Committed revision\s+(\d+)/i.exec(commit.stdout)?.[1] ?? null;
    if (!revision) {
        return {
            success: false,
            commitRevision: null,
            outOfDate: false,
            verificationFailed: true,
            errorOutput: 'SVN 返回成功但无法取得提交版本，必须核验提交结果',
        };
    }

    return postVerifySvnCommit(root, rootUrl, prefix, revision, plan);
}
