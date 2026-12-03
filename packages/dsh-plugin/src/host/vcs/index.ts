/**
 * VCS 适配层统一入口：聚合 GitAdapter、SvnAdapter、SVN XML、临时补丁提交、外部影子 Git 与零子进程分支探测。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { VcsType } from '../domain/types.js';
import { GitAdapter } from './git.js';
import { SvnAdapter } from './svn.js';
import type { VcsAdapter } from './types.js';

export { GitAdapter } from './git.js';
export {
    buildTempPatchCommitFromBase,
    detectPatchStrip,
    hasConflictMarkers,
    type TempPatchCommitResult,
} from './git-temp-patch.js';
export {
    checkSvnPatchViaShadowGit,
    exportSvnWorkingTreeDiffViaShadowGit,
    mergeSvnPatchWithShadowGit,
    type ShadowGitHandle,
    type SvnShadowMergeResult,
} from './shadow-git-ops.js';
export {
    checkShadowVolumeGuardrails,
    ensureSvnShadowBaseline,
    type ShadowGitMeta,
} from './shadow-git-repo.js';
export {
    buildShadowExcludeContent,
    checkPatchInsideShadowScope,
    checkShadowWhitelist,
    resolveShadowGitDir,
    validateExternalShadowGitPath,
    type ResolvedShadowGitDir,
} from './shadow-git-rules.js';
export {
    classifySvnApprovalPatch,
    parseSvnStatusEntries,
    SvnAdapter,
    svnPatchReportsConflict,
} from './svn.js';
export {
    decodeXmlEntities,
    isSvnNotFoundStderr,
    isSvnOutOfDateStderr,
    joinSvnUrl,
    parseSvnInfoXml,
    parseSvnLogXml,
    parseSvnProplistXml,
    parseSvnStatusXml,
    parseXmlAttributes,
    readSvnApprovalBinding,
    SVN_APPROVAL_SOURCE,
    svnApprovalBinding,
    svnApprovalSourceMetadata,
    svnPeg,
    type SvnApprovalBinding,
    type SvnInfoXmlEntry,
    type SvnLogXmlEntry,
    type SvnStatusXmlEntry,
    type SvnTargetProperties,
} from './svn-xml.js';
export * from './types.js';

export function createVcs(type: VcsType, root: string, baseBranch = ''): VcsAdapter {
    return type === 'git' ? new GitAdapter(root, baseBranch) : new SvnAdapter(root);
}

/**
 * 零子进程读取 Git 工作副本当前分支名（兼容普通 `.git/` 目录与 worktree/submodule 的 `.git` 指针文件）。
 * 若处于 detached HEAD 或无法读取则返回空字符串。
 */
export function readGitBranchFast(repoRoot: string): string {
    try {
        const dotGit = path.join(repoRoot, '.git');
        if (!existsSync(dotGit)) return '';
        const st = statSync(dotGit);
        let gitDir = dotGit;
        if (st.isFile()) {
            const pointer = readFileSync(dotGit, 'utf8').trim();
            const match = /^gitdir:\s*(.+)$/i.exec(pointer);
            if (!match?.[1]) return '';
            gitDir = path.resolve(repoRoot, match[1].trim());
        }
        const headPath = path.join(gitDir, 'HEAD');
        if (!existsSync(headPath)) return '';
        const head = readFileSync(headPath, 'utf8').trim();
        const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        return refMatch?.[1]?.trim() ?? '';
    } catch {
        return '';
    }
}
