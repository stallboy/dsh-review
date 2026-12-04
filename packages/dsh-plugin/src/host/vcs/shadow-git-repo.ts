/**
 * SVN 外部影子 Git 仓库生命周期、体积护栏与主分支基线同步：
 * - 初始化时直接写入 `repo.git/config`（替代 6 次 `git config` 子进程）；
 * - 增量同步以 `git write-tree` 对比 `HEAD^{tree}`（替代非零退出的 `git diff --cached --quiet`）；
 * - 不直接依赖上层 `reviewers.ts`，由调用方显式传入 `ShadowGitConfig`（缺省取协议默认配置）。
 */

import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultShadowGitConfig, type ShadowGitConfig } from '@dsh-review/protocol';
import { isProcessTreeNotStoppedError, ProcessTreeNotStoppedError } from '../runtime/errors.js';
import { atomicWriteJson } from '../runtime/settings.js';
import { runProcess } from '../runtime/shell.js';
import {
    buildShadowExcludeContent,
    configDigest,
    resolveShadowGitDir,
    runShadowGit,
} from './shadow-git-rules.js';
import { readSvnApprovalBinding } from './svn-xml.js';
import { describeProcess, toRepoRelative, VCS_TIMEOUT_MS } from './types.js';

export interface ShadowGitMeta {
    version: 1;
    svnRoot: string;
    svnUuid: string;
    relativeUrl: string;
    revMap: Record<string, string>;
    lastSvnRev: string | null;
    lastGitHead: string | null;
    configHash: string;
}

export async function readShadowMeta(metaPath: string): Promise<ShadowGitMeta | null> {
    try {
        const text = await readFile(metaPath, 'utf8');
        const parsed = JSON.parse(text) as Partial<ShadowGitMeta>;
        if (
            parsed.version !== 1 ||
            typeof parsed.svnRoot !== 'string' ||
            typeof parsed.svnUuid !== 'string' ||
            typeof parsed.relativeUrl !== 'string' ||
            !parsed.revMap ||
            typeof parsed.revMap !== 'object'
        ) {
            return null;
        }
        return {
            version: 1,
            svnRoot: parsed.svnRoot,
            svnUuid: parsed.svnUuid,
            relativeUrl: parsed.relativeUrl,
            revMap: parsed.revMap as Record<string, string>,
            lastSvnRev: typeof parsed.lastSvnRev === 'string' ? parsed.lastSvnRev : null,
            lastGitHead: typeof parsed.lastGitHead === 'string' ? parsed.lastGitHead : null,
            configHash: typeof parsed.configHash === 'string' ? parsed.configHash : '',
        };
    } catch {
        return null;
    }
}

function buildShadowGitConfigText(initialConfig: string): string {
    const fileMode = process.platform === 'win32' ? 'false' : 'true';
    const hasCore = /^\[core\]/m.test(initialConfig);
    const cleaned = initialConfig
        .replace(/^\s*bare\s*=.*$/gm, '')
        .replace(/^\s*filemode\s*=.*$/gm, '')
        .replace(/^\s*autocrlf\s*=.*$/gm, '')
        .replace(/^\s*quotepath\s*=.*$/gm, '')
        .replace(/^\s*fsmonitor\s*=.*$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd();
    const coreEntries = [
        '\tbare = false',
        '\tautocrlf = false',
        '\tquotepath = false',
        '\tfsmonitor = false',
        `\tfilemode = ${fileMode}`,
    ].join('\n');
    const withCore = hasCore
        ? cleaned.replace(/^\[core\]/m, `[core]\n${coreEntries}`)
        : `${cleaned}\n[core]\n${coreEntries}`;
    return `${withCore}\n[commit]\n\tgpgsign = false\n`;
}

async function initFreshShadowRepo(
    shadowDir: string,
    repoGitDir: string,
    excludeContent: string,
    signal?: AbortSignal,
): Promise<void> {
    await rm(shadowDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(
        () => undefined,
    );
    await mkdir(repoGitDir, { recursive: true });
    const env = {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(repoGitDir, 'dsh-no-global-config'),
        LC_ALL: 'C',
    };
    const init = await runProcess('git', ['init', '--bare', '-q', repoGitDir], {
        cwd: shadowDir,
        timeoutMs: VCS_TIMEOUT_MS,
        env,
        killTreeOnExit: true,
        ...(signal ? { signal } : {}),
    });
    if (init.processTreeStopped === false) {
        throw new ProcessTreeNotStoppedError(
            `初始化外部影子 Git 退出后无法确认进程树完全停止，已保留现场：${describeProcess(init)}`,
        );
    }
    if (init.code !== 0) {
        throw new Error(`初始化外部影子 Git 失败：${describeProcess(init)}`);
    }
    const configPath = path.join(repoGitDir, 'config');
    const initialConfig = await readFile(configPath, 'utf8').catch(() => '');
    await writeFile(configPath, buildShadowGitConfigText(initialConfig), 'utf8');
    await writeFile(path.join(repoGitDir, 'info', 'exclude'), excludeContent, 'utf8');
}

export async function openOrCreateShadowRepo(params: {
    svnRoot: string;
    shadowGitRoot?: string;
    config: ShadowGitConfig;
    binding: { uuid: string; relativeUrl: string };
    signal?: AbortSignal;
}): Promise<{
    shadowDir: string;
    repoGitDir: string;
    metaPath: string;
    meta: ShadowGitMeta;
    freshlyCreated: boolean;
    configChanged: boolean;
}> {
    const { svnRoot, shadowGitRoot, config, binding, signal } = params;
    const resolved = await resolveShadowGitDir(svnRoot, shadowGitRoot);
    const excludeContent = await buildShadowExcludeContent(svnRoot, config);
    const cfgHash = configDigest(config);

    const existing = await readShadowMeta(resolved.metaPath);
    const repoValid =
        existing !== null &&
        existing.svnRoot === resolved.canonicalRoot &&
        existing.svnUuid === binding.uuid &&
        existing.relativeUrl === binding.relativeUrl &&
        existsSync(path.join(resolved.repoGitDir, 'HEAD'));

    if (repoValid) {
        const configChanged =
            existing.configHash !== cfgHash ||
            !existsSync(path.join(resolved.repoGitDir, 'info', 'exclude'));
        if (configChanged) {
            await writeFile(
                path.join(resolved.repoGitDir, 'info', 'exclude'),
                excludeContent,
                'utf8',
            );
            existing.configHash = cfgHash;
            // AC-APPROVE-MERGE-01：忽略/白名单规则变更后失效历史 revMap，按需通过 svn cat 重建。
            existing.revMap = {};
            await atomicWriteJson(resolved.metaPath, existing);
        }
        return { ...resolved, meta: existing, freshlyCreated: false, configChanged };
    }

    await initFreshShadowRepo(resolved.shadowDir, resolved.repoGitDir, excludeContent, signal);
    const meta: ShadowGitMeta = {
        version: 1,
        svnRoot: resolved.canonicalRoot,
        svnUuid: binding.uuid,
        relativeUrl: binding.relativeUrl,
        revMap: {},
        lastSvnRev: null,
        lastGitHead: null,
        configHash: cfgHash,
    };
    await atomicWriteJson(resolved.metaPath, meta);
    return { ...resolved, meta, freshlyCreated: true, configChanged: true };
}

/** 建库与增量同步前按单文件/总文件数/总体积护栏预检，杜绝把大资源目录静默纳入影子 Git。 */
export async function checkShadowVolumeGuardrails(
    repoGitDir: string,
    svnRoot: string,
    config: ShadowGitConfig,
    signal?: AbortSignal,
): Promise<
    | { ok: true; totalFiles: number; totalBytes: number }
    | { ok: false; detail: string; processTreeNotStopped?: boolean }
> {
    const listed = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { ...(signal ? { signal } : {}) },
    );
    if (listed.processTreeStopped === false) {
        return {
            ok: false,
            processTreeNotStopped: true,
            detail: `枚举影子 Git 纳入范围文件退出后无法确认进程树完全停止，已保留现场：${describeProcess(listed)}`,
        };
    }
    if (listed.code !== 0 || listed.truncated || listed.timedOut || listed.aborted) {
        return { ok: false, detail: `无法枚举影子 Git 纳入范围文件：${describeProcess(listed)}` };
    }
    const files = [
        ...new Set(
            listed.stdout
                .split('\0')
                .map((s) => toRepoRelative(s))
                .filter(Boolean),
        ),
    ];
    if (files.length > config.maxTotalFiles) {
        return {
            ok: false,
            detail: `SVN 影子 Git 纳入文件数（${String(files.length)}）超过上限 ${String(config.maxTotalFiles)}，请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 限定源码目录`,
        };
    }
    let totalBytes = 0;
    for (const rel of files) {
        const abs = path.join(svnRoot, rel);
        const st = await lstat(abs).catch(() => null);
        if (!st?.isFile() || st.isSymbolicLink()) continue;
        if (st.size > config.maxFileBytes) {
            return {
                ok: false,
                detail: `SVN 影子 Git 检测到超大文件 ${rel}（${String(st.size)} 字节 > 上限 ${String(config.maxFileBytes)} 字节），请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 或 exclude_paths`,
            };
        }
        totalBytes += st.size;
        if (totalBytes > config.maxTotalBytes) {
            return {
                ok: false,
                detail: `SVN 影子 Git 纳入总体积（>${String(config.maxTotalBytes)} 字节）超限，请在 .ai-review/reviewers.yml 配置 shadow_git.include_paths 限定源码目录`,
            };
        }
    }
    return { ok: true, totalFiles: files.length, totalBytes };
}

export async function clearShadowMergeFiles(repoGitDir: string): Promise<void> {
    for (const marker of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
        await rm(path.join(repoGitDir, marker), { force: true });
    }
    if (existsSync(path.join(repoGitDir, 'MERGE_HEAD'))) {
        throw new Error('清理外部影子 Git MERGE_HEAD 失败');
    }
}

export async function ensureMainBranchSynced(params: {
    repoGitDir: string;
    metaPath: string;
    svnRoot: string;
    meta: ShadowGitMeta;
    config: ShadowGitConfig;
    currentSvnRev: string;
    signal?: AbortSignal;
}): Promise<
    | { ok: true; head: string }
    | {
          ok: false;
          kind: 'invalid_candidate' | 'unavailable' | 'process_tree_not_stopped';
          detail: string;
      }
> {
    const { repoGitDir, metaPath, svnRoot, meta, config, currentSvnRev, signal } = params;

    await clearShadowMergeFiles(repoGitDir).catch(() => undefined);

    const guardrail = await checkShadowVolumeGuardrails(repoGitDir, svnRoot, config, signal);
    if (!guardrail.ok) {
        return guardrail.processTreeNotStopped
            ? { ok: false, kind: 'process_tree_not_stopped', detail: guardrail.detail }
            : { ok: false, kind: 'invalid_candidate', detail: guardrail.detail };
    }

    const sym = await runShadowGit(
        repoGitDir,
        svnRoot,
        ['symbolic-ref', 'HEAD', 'refs/heads/main'],
        { ...(signal ? { signal } : {}) },
    );
    if (sym.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `恢复影子 Git 主分支引用退出后无法确认进程树完全停止，已保留现场：${describeProcess(sym)}`,
        };
    }
    if (sym.code !== 0) {
        return {
            ok: false,
            kind: 'unavailable',
            detail: `恢复影子 Git 主分支引用失败：${describeProcess(sym)}`,
        };
    }
    if (meta.lastGitHead) {
        const upd = await runShadowGit(
            repoGitDir,
            svnRoot,
            ['update-ref', 'refs/heads/main', meta.lastGitHead],
            { ...(signal ? { signal } : {}) },
        );
        if (upd.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `对齐影子 Git 主分支提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(upd)}`,
            };
        }
        if (upd.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `对齐影子 Git 主分支提交失败：${describeProcess(upd)}`,
            };
        }
        const rt = await runShadowGit(repoGitDir, svnRoot, ['read-tree', meta.lastGitHead], {
            ...(signal ? { signal } : {}),
        });
        if (rt.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `加载影子 Git 主分支索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(rt)}`,
            };
        }
        if (rt.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `加载影子 Git 主分支索引失败：${describeProcess(rt)}`,
            };
        }
    } else {
        await rm(path.join(repoGitDir, 'index'), { force: true }).catch(() => undefined);
    }

    const add = await runShadowGit(repoGitDir, svnRoot, ['add', '-A'], {
        ...(signal ? { signal } : {}),
    });
    if (add.processTreeStopped === false) {
        return {
            ok: false,
            kind: 'process_tree_not_stopped',
            detail: `同步影子 Git 索引退出后无法确认进程树完全停止，已保留现场：${describeProcess(add)}`,
        };
    }
    if (add.code !== 0) {
        return {
            ok: false,
            kind: 'unavailable',
            detail: `同步影子 Git 索引失败：${describeProcess(add)}`,
        };
    }

    let head = meta.lastGitHead;
    let needCommit = head === null;
    if (head !== null) {
        // 使用退出码恒 0 的 `write-tree` 对比 `HEAD^{tree}`，替代返回码为 1 的 `diff --cached --quiet`。
        const stagedTree = await runShadowGit(repoGitDir, svnRoot, ['write-tree'], {
            ...(signal ? { signal } : {}),
        });
        if (stagedTree.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `核对影子 Git 暂存区树对象退出后无法确认进程树完全停止，已保留现场：${describeProcess(stagedTree)}`,
            };
        }
        if (stagedTree.code !== 0 || !stagedTree.stdout.trim()) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `核对影子 Git 暂存区树对象失败：${describeProcess(stagedTree)}`,
            };
        }
        const headTree = await runShadowGit(repoGitDir, svnRoot, ['rev-parse', 'HEAD^{tree}'], {
            ...(signal ? { signal } : {}),
        });
        if (headTree.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `读取影子 Git 基线树对象退出后无法确认进程树完全停止，已保留现场：${describeProcess(headTree)}`,
            };
        }
        if (headTree.code !== 0 || !headTree.stdout.trim()) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `读取影子 Git 基线树对象失败：${describeProcess(headTree)}`,
            };
        }
        needCommit = stagedTree.stdout.trim() !== headTree.stdout.trim();
    }

    if (needCommit) {
        const commit = await runShadowGit(
            repoGitDir,
            svnRoot,
            ['commit', '-q', '--no-verify', '--allow-empty', '-m', `svn sync r${currentSvnRev}`],
            { ...(signal ? { signal } : {}) },
        );
        if (commit.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `写入影子 Git 快照提交退出后无法确认进程树完全停止，已保留现场：${describeProcess(commit)}`,
            };
        }
        if (commit.code !== 0) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `写入影子 Git 快照提交失败：${describeProcess(commit)}`,
            };
        }
        const revRes = await runShadowGit(repoGitDir, svnRoot, ['rev-parse', 'HEAD'], {
            ...(signal ? { signal } : {}),
        });
        if (revRes.processTreeStopped === false) {
            return {
                ok: false,
                kind: 'process_tree_not_stopped',
                detail: `读取影子 Git HEAD 退出后无法确认进程树完全停止，已保留现场：${describeProcess(revRes)}`,
            };
        }
        if (revRes.code !== 0 || !revRes.stdout.trim()) {
            return {
                ok: false,
                kind: 'unavailable',
                detail: `读取影子 Git HEAD 失败：${describeProcess(revRes)}`,
            };
        }
        head = revRes.stdout.trim();
    }

    if (!head) {
        return { ok: false, kind: 'unavailable', detail: '无法取得影子 Git 基线提交' };
    }

    const curNum = Number(currentSvnRev);
    const hasNewer =
        Number.isFinite(curNum) &&
        Object.keys(meta.revMap).some((r) => {
            const n = Number(r);
            return Number.isFinite(n) && n > curNum;
        });
    // SPEC §5.2.1：严禁以更新的目录树覆写 revMap 中已存在的更小版本号映射。
    if (!Object.hasOwn(meta.revMap, currentSvnRev) && !hasNewer) {
        meta.revMap[currentSvnRev] = head;
    }
    if (!hasNewer) {
        meta.lastSvnRev = currentSvnRev;
    }
    meta.lastGitHead = head;
    await atomicWriteJson(metaPath, meta);
    return { ok: true, head };
}

/** 审查起点在当前 SVN 基线建立/推进外部影子 Git 快照（受体积护栏保护）。 */
export async function ensureSvnShadowBaseline(params: {
    svnRoot: string;
    currentSvnRev: string;
    shadowGitRoot?: string;
    config?: ShadowGitConfig;
    signal?: AbortSignal;
}): Promise<
    { ok: true; gitCommit: string } | { ok: false; detail: string; processTreeNotStopped?: boolean }
> {
    const { svnRoot, currentSvnRev, shadowGitRoot, signal } = params;
    let binding: Awaited<ReturnType<typeof readSvnApprovalBinding>>;
    try {
        binding = await readSvnApprovalBinding(svnRoot, signal);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isProcessTreeNotStoppedError(error) || message.includes('进程树未确认停止')) {
            return { ok: false, processTreeNotStopped: true, detail: message };
        }
        return { ok: false, detail: '无法读取 SVN 工作副本绑定信息' };
    }
    if (!binding) return { ok: false, detail: '无法读取 SVN 工作副本绑定信息' };
    const config = params.config ?? defaultShadowGitConfig();
    try {
        const repo = await openOrCreateShadowRepo({
            svnRoot,
            ...(shadowGitRoot ? { shadowGitRoot } : {}),
            config,
            binding,
            ...(signal ? { signal } : {}),
        });
        const synced = await ensureMainBranchSynced({
            repoGitDir: repo.repoGitDir,
            metaPath: repo.metaPath,
            svnRoot,
            meta: repo.meta,
            config,
            currentSvnRev,
            ...(signal ? { signal } : {}),
        });
        if (!synced.ok) {
            return synced.kind === 'process_tree_not_stopped'
                ? { ok: false, processTreeNotStopped: true, detail: synced.detail }
                : { ok: false, detail: synced.detail };
        }
        return { ok: true, gitCommit: synced.head };
    } catch (error) {
        if (isProcessTreeNotStoppedError(error)) {
            return { ok: false, processTreeNotStopped: true, detail: error.message };
        }
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
}
