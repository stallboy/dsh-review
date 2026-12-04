/**
 * Git 跨记录版本增量对比模块：
 * 在独立临时仓库（通过 objects/info/alternates 零拷贝复用对象库）中物化两版补丁，
 * 支持同基线直接对比与跨基线三方合并对比，失败自动降级为 hunk 级回退视图。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildHunkFallbackDiff } from '../domain/patch.js';
import type { InterRevisionDiff } from '../domain/types.js';
import { detectPatchStrip } from './git-temp-patch.js';
import { describeProcess, git, type DiffInput } from './types.js';

async function patchStripForFile(patchPath: string): Promise<'-p0' | '-p1'> {
    const text = await readFile(patchPath, 'utf8').catch(() => '');
    return detectPatchStrip(text);
}

async function withIsolatedDiffRepo<T>(
    repoRoot: string,
    base: string,
    run: (dir: string) => Promise<T>,
): Promise<T> {
    const commonDirRes = await git(repoRoot, ['rev-parse', '--git-common-dir']);
    if (commonDirRes.code !== 0 || !commonDirRes.stdout.trim()) {
        throw new Error(`无法定位 Git 对象目录：${describeProcess(commonDirRes)}`);
    }
    const gitCommonDir = path.resolve(repoRoot, commonDirRes.stdout.trim());
    const objectsDir = path.join(gitCommonDir, 'objects');
    const dir = path.join(tmpdir(), 'dsh-code-review-diff', randomUUID());
    await mkdir(dir, { recursive: true });
    try {
        const init = await git(dir, ['init', '-q']);
        if (init.code !== 0) {
            throw new Error(`无法初始化临时 diff 仓库：${describeProcess(init)}`);
        }
        const altFile = path.join(dir, '.git', 'objects', 'info', 'alternates');
        await mkdir(path.dirname(altFile), { recursive: true });
        await writeFile(altFile, `${objectsDir.replaceAll('\\', '/')}\n`, 'utf8');
        const checkout = await git(dir, ['checkout', '-q', '--detach', base]);
        if (checkout.code !== 0) {
            throw new Error(`无法检出临时 diff 基线 ${base}：${describeProcess(checkout)}`);
        }
        return await run(dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

async function materializePatch(dir: string, patchPath: string, label: string): Promise<string> {
    const strip = await patchStripForFile(patchPath);
    const apply = await git(dir, [
        '-c',
        'apply.whitespace=nowarn',
        'apply',
        strip,
        '--binary',
        '--',
        patchPath,
    ]);
    if (apply.code !== 0) throw new Error(`${label}补丁应用失败：${describeProcess(apply)}`);
    await git(dir, ['add', '-A']);
    const commit = await git(dir, [
        '-c',
        'user.name=AI Review Diff',
        '-c',
        'user.email=ai-review@local',
        'commit',
        '-q',
        '--no-verify',
        '-m',
        label,
    ]);
    if (commit.code !== 0) throw new Error(`${label}临时提交失败：${describeProcess(commit)}`);
    const head = await git(dir, ['rev-parse', 'HEAD']);
    return head.stdout.trim();
}

async function withTempPatches<T>(
    fromPatchText: string,
    toPatchText: string,
    run: (fromFile: string, toFile: string) => Promise<T>,
): Promise<T> {
    const scratch = await mkdtemp(path.join(tmpdir(), 'dsh-diff-patches-'));
    try {
        const fromFile = path.join(scratch, 'from.patch');
        const toFile = path.join(scratch, 'to.patch');
        await writeFile(fromFile, fromPatchText, 'utf8');
        await writeFile(toFile, toPatchText, 'utf8');
        return await run(fromFile, toFile);
    } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    }
}

export async function computeGitInterRevisionDiff(
    repoRoot: string,
    input: DiffInput,
): Promise<InterRevisionDiff> {
    const sameBase = input.fromBase === input.toBase;
    if (sameBase) {
        try {
            const unifiedDiff = await withTempPatches(
                input.fromPatchText,
                input.toPatchText,
                (fromFile, toFile) =>
                    withIsolatedDiffRepo(repoRoot, input.fromBase, async (dir) => {
                        const left = await materializePatch(
                            dir,
                            fromFile,
                            `rev ${String(input.fromRevision)}`,
                        );
                        await git(dir, ['reset', '--hard', input.fromBase]);
                        await git(dir, ['clean', '-fdq', '-e', '.ai-review']);
                        const right = await materializePatch(
                            dir,
                            toFile,
                            `rev ${String(input.toRevision)}`,
                        );
                        const diff = await git(dir, [
                            '-c',
                            'diff.noprefix=false',
                            'diff',
                            '--no-ext-diff',
                            '--binary',
                            left,
                            right,
                        ]);
                        if (diff.code !== 0) throw new Error(describeProcess(diff));
                        return diff.stdout;
                    }),
            );
            return {
                resolutionMode: 'same_base_direct',
                unifiedDiff,
                fromRevision: input.fromRevision,
                toRevision: input.toRevision,
                fromBase: input.fromBase,
                toBase: input.toBase,
                notes: ['两版基线相同，已直接比较两个版本的最终代码树。'],
            };
        } catch (error) {
            return buildHunkFallbackDiff(
                input.fromRevision,
                input.toRevision,
                input.fromBase,
                input.toBase,
                input.fromPatchText,
                input.toPatchText,
                [`同基线直接比较失败：${error instanceof Error ? error.message : String(error)}`],
            );
        }
    }

    try {
        const unifiedDiff = await withTempPatches(
            input.fromPatchText,
            input.toPatchText,
            (fromFile, toFile) =>
                withIsolatedDiffRepo(repoRoot, input.toBase, async (dir) => {
                    const fromStrip = await patchStripForFile(fromFile);
                    const appliable = await git(dir, [
                        '-c',
                        'apply.whitespace=nowarn',
                        'apply',
                        '--3way',
                        fromStrip,
                        '--binary',
                        '--',
                        fromFile,
                    ]);
                    if (appliable.code !== 0) {
                        throw new Error(`旧补丁无法三方应用：${describeProcess(appliable)}`);
                    }
                    await git(dir, ['add', '-A']);
                    const commit = await git(dir, [
                        '-c',
                        'user.name=AI Review Diff',
                        '-c',
                        'user.email=ai-review@local',
                        'commit',
                        '-q',
                        '--no-verify',
                        '-m',
                        `rev ${String(input.fromRevision)} on ${input.toBase}`,
                    ]);
                    if (commit.code !== 0) {
                        throw new Error(`旧版本临时提交失败：${describeProcess(commit)}`);
                    }
                    const left = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
                    await git(dir, ['reset', '--hard', input.toBase]);
                    await git(dir, ['clean', '-fdq', '-e', '.ai-review']);
                    const right = await materializePatch(
                        dir,
                        toFile,
                        `rev ${String(input.toRevision)}`,
                    );
                    const diff = await git(dir, [
                        '-c',
                        'diff.noprefix=false',
                        'diff',
                        '--no-ext-diff',
                        '--binary',
                        left,
                        right,
                    ]);
                    if (diff.code !== 0) throw new Error(describeProcess(diff));
                    return diff.stdout;
                }),
        );
        return {
            resolutionMode: 'cross_base_3way_clean',
            unifiedDiff,
            fromRevision: input.fromRevision,
            toRevision: input.toRevision,
            fromBase: input.fromBase,
            toBase: input.toBase,
            notes: [`旧补丁已三方应用到新基线 ${input.toBase}，增量对比基于新基线的代码树。`],
        };
    } catch (error) {
        return buildHunkFallbackDiff(
            input.fromRevision,
            input.toRevision,
            input.fromBase,
            input.toBase,
            input.fromPatchText,
            input.toPatchText,
            [
                `基线已迁移（${input.fromBase} → ${input.toBase}）且旧补丁无法干净三方应用。`,
                error instanceof Error ? error.message : String(error),
            ],
        );
    }
}
