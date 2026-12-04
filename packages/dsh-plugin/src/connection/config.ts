/**
 * 中央连接配置契约与工作副本候选发现：
 * - 复用 `@dsh-review/protocol` 的 `normalizeCenterUrl` 单一真源；
 * - Git 候选发现优先走零子进程 `readGitBranchFast`，仅在 worktree/detached 时回退 `git` 命令。
 */

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { normalizeCenterUrl } from '@dsh-review/protocol';
import type { NodeExecutionSettings } from '../host/domain/types.js';
import { inspectVcsDirectory } from '../host/runtime/settings.js';
import { runProcess } from '../host/runtime/shell.js';
import { readGitBranchFast } from '../host/vcs/index.js';
import { readJson, saveJson } from './store.js';

export { normalizeCenterUrl, readJson, saveJson };

export const AMBIGUOUS_VCS_ERROR =
    '工作副本目录同时存在 .svn 与 .git，请在设置/节点配置中显式指定 vcsType 为 "svn" 或 "git"';

export interface Candidate {
    id: string;
    label: string;
    root: string;
    current: boolean;
    vcsType?: 'git' | 'svn';
    target?: string;
    error?: string;
}

export interface SelectedWorkspace {
    workspaceId: string;
    root: string;
    label: string;
    enabled: boolean;
    vcsType: 'git' | 'svn';
    target: string;
    projectId?: string;
    /** 按工作副本覆盖节点默认执行配置（AC-SETTINGS-01）。 */
    settings?: Partial<NodeExecutionSettings>;
}

export interface ConnectionProfile {
    nodeId: string;
    workspaces: SelectedWorkspace[];
    centerUrl?: string;
    label?: string;
}

export interface ConnectionConfig {
    version: 1;
    mode: 'local' | 'external';
    enabled: boolean;
    forcedStopped?: true;
    centerUrl: string;
    centralId: string;
    reviewIdentity: string;
    /** 节点默认本地执行配置（AC-SETTINGS-01）。 */
    executionSettings?: NodeExecutionSettings;
    profiles: Record<string, ConnectionProfile>;
}

export interface ConnectionSecrets {
    password: string;
    localCentralId?: string;
    localReviewIdentity?: string;
    nodes: Record<string, { nodeId: string; token: string }>;
}

export async function resolveWorktree(
    directory: string,
): Promise<{ root: string; vcsType: 'git' | 'svn' }> {
    // 对齐 host/runtime/settings.ts 的 VCS 探测语义（AC-APPROVE-MERGE-01）：
    // 先检查 .svn/.git 共存与最近层级归属，避免共存目录或嵌套于父 Git 仓下的 SVN 副本被静默判为 git。
    const targetDir = await realpath(directory).catch(() => directory);
    const inspected = inspectVcsDirectory(targetDir);
    if (inspected.ambiguous) {
        throw new Error(AMBIGUOUS_VCS_ERROR);
    }
    if (inspected.vcsType === 'svn') {
        const svn = await runProcess('svn', ['info', '--show-item', 'wc-root', '.'], {
            cwd: targetDir,
            timeoutMs: 10000,
            killTreeOnExit: true,
            fastLeafProcess: true,
        });
        if (svn.code !== 0) throw new Error('不是有效的 Git/SVN 工作副本，或所需工具不可用');
        const root = await realpath(svn.stdout.trim());
        if (inspectVcsDirectory(root).ambiguous) {
            throw new Error(AMBIGUOUS_VCS_ERROR);
        }
        return { root, vcsType: 'svn' };
    }
    if (inspected.vcsType === 'git') {
        const git = await runProcess('git', ['rev-parse', '--show-toplevel'], {
            cwd: targetDir,
            timeoutMs: 10000,
            killTreeOnExit: true,
            fastLeafProcess: true,
        });
        if (git.code !== 0) throw new Error('不是有效的 Git/SVN 工作副本，或所需工具不可用');
        const root = await realpath(git.stdout.trim());
        if (inspectVcsDirectory(root).ambiguous) {
            throw new Error(AMBIGUOUS_VCS_ERROR);
        }
        return { root, vcsType: 'git' };
    }
    throw new Error('不是有效的 Git/SVN 工作副本，或所需工具不可用');
}

async function resolveTargetForWorktree(root: string, vcsType: 'git' | 'svn'): Promise<string> {
    if (vcsType === 'git') {
        const fast = await readGitBranchFast(root);
        if (fast) return fast;
    }
    const branch = await runProcess(
        vcsType,
        vcsType === 'git'
            ? ['branch', '--show-current']
            : ['info', '--show-item', 'relative-url', '.'],
        { cwd: root, timeoutMs: 10000, killTreeOnExit: true, fastLeafProcess: true },
    );
    const target = branch.stdout.trim();
    if (branch.code !== 0 || !target) {
        throw new Error('无法确定目标分支，请先检出明确的目标');
    }
    return target;
}

export async function discoverCandidates(
    inputs: Array<{ root: string; label?: string; current?: boolean }>,
): Promise<Candidate[]> {
    const candidates = new Map<string, Candidate>();
    for (const input of inputs) {
        let root = input.root;
        let vcsType: 'git' | 'svn' | undefined;
        let target: string | undefined;
        let error: string | undefined;
        try {
            root = await realpath(root);
            const worktree = await resolveWorktree(root);
            root = worktree.root;
            vcsType = worktree.vcsType;
            target = await resolveTargetForWorktree(root, vcsType);
        } catch (caught) {
            error = caught instanceof Error ? caught.message : '无法读取工作副本';
        }
        const identity = process.platform === 'win32' ? root.toLowerCase() : root;
        const id = createHash('sha256').update(identity).digest('hex').slice(0, 24);
        const existing = candidates.get(id);
        if (existing) {
            existing.current ||= Boolean(input.current);
            continue;
        }
        candidates.set(id, {
            id,
            root,
            label: input.label || path.basename(root),
            current: Boolean(input.current),
            ...(vcsType ? { vcsType } : {}),
            ...(target ? { target } : {}),
            ...(error ? { error } : {}),
        });
    }
    return [...candidates.values()];
}
