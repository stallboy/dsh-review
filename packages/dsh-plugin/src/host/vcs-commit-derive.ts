/**
 * 批准提交派生（AC-APPROVE-01 / SPEC §4.4）：
 * 按具体批准快照身份精确派生单次原子业务提交，优先按所选方案补丁的业务路径核验，
 * 并以目标提交 C 当时的 review.md 补丁账本检查补丁留存。
 */

import { parseReviewMarkdown } from './frontmatter.js';
import {
    approvalIdentityKey,
    decodeSvnPath,
    decodeXmlEntities,
    describeProcess,
    extractReviewApproval,
    git,
    svn,
    svnRepoPath,
    toRepoRelative,
    type ApprovalDeriveInput,
    type VcsAdapter,
} from './vcs-types.js';
import type { ApprovalCommitLookup } from './types.js';

function reviewDirPrefix(reviewPath: string): string {
    const normalized = toRepoRelative(reviewPath);
    const idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(0, idx) : '';
}

function patchPathsFromReviewText(
    reviewPath: string,
    reviewText: string | null,
    fallback: string[],
): string[] {
    if (!reviewText) return fallback;
    try {
        const parsed = parseReviewMarkdown(reviewText);
        const dir = reviewDirPrefix(reviewPath);
        return parsed.meta.patches.map((p) => (dir ? `${dir}/${p.patch}` : p.patch));
    } catch {
        return fallback;
    }
}

export async function deriveGitApprovalCommit(
    vcs: VcsAdapter,
    input: ApprovalDeriveInput,
): Promise<ApprovalCommitLookup> {
    const deliveryPaths = (
        input.approvedPatchPaths && input.approvedPatchPaths.length > 0
            ? input.approvedPatchPaths
            : input.targetFiles
    )
        .map(toRepoRelative)
        .filter(Boolean);

    const reviewProbe = await vcs.getCommitProbe([input.reviewPath]);
    const targetApproval =
        input.approval ??
        extractReviewApproval(
            reviewProbe ? await vcs.readFileAt(reviewProbe, input.reviewPath) : null,
        );
    if (!targetApproval) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: '无法读取已批准快照，无法派生业务提交',
        };
    }

    const expectedKey = approvalIdentityKey(targetApproval);
    // --full-history 防止合并简化跳过侧分支上曾写入审批快照的提交。
    const history = await git(vcs.root, [
        'log',
        '-m',
        '--full-history',
        '--format=%H',
        '--',
        input.reviewPath,
    ]);
    if (history.code !== 0 || history.truncated) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: `历史不可读：${describeProcess(history)}`,
        };
    }
    const commits = [
        ...new Set(
            history.stdout
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean),
        ),
    ];
    const matches: string[] = [];
    let shallowSkipped = false;
    let unreadableCommit: string | null = null;

    for (const commit of commits) {
        const reviewTextAtCommit = await vcs.readFileAt(commit, input.reviewPath);
        const currentApproval = extractReviewApproval(reviewTextAtCommit);
        if (!currentApproval || approvalIdentityKey(currentApproval) !== expectedKey) continue;

        const parentList = await git(vcs.root, ['show', '-s', '--format=%P', commit]);
        if (parentList.code !== 0 || parentList.truncated) {
            unreadableCommit = commit;
            continue;
        }
        const parents = [
            ...new Set(
                parentList.stdout
                    .split(/\s+/)
                    .map((item) => item.trim())
                    .filter(Boolean),
            ),
        ];

        let parentUnreadable = false;
        let parentAlreadyApproved = false;
        for (const parent of parents) {
            const parentExists = await git(vcs.root, ['cat-file', '-e', `${parent}^{commit}`]);
            if (parentExists.code !== 0) {
                parentUnreadable = true;
                break;
            }
            const parentApproval = extractReviewApproval(
                await vcs.readFileAt(parent, input.reviewPath),
            );
            if (parentApproval && approvalIdentityKey(parentApproval) === expectedKey) {
                parentAlreadyApproved = true;
                break;
            }
        }
        if (parentUnreadable) {
            shallowSkipped = true;
            continue;
        }
        if (parentAlreadyApproved) continue;

        // 仅校验目标提交 C 当时的 review.md 所声明的补丁文件（避免重开追加新补丁后破坏旧批准派生）
        const expectedPatchesAtCommit = patchPathsFromReviewText(
            input.reviewPath,
            reviewTextAtCommit,
            input.patchPaths,
        );
        let allPatchesPresent = true;
        for (const patchPath of expectedPatchesAtCommit) {
            const exists = await git(vcs.root, [
                'cat-file',
                '-e',
                `${commit}:${toRepoRelative(patchPath)}`,
            ]);
            if (exists.code !== 0) {
                allPatchesPresent = false;
                break;
            }
        }
        if (!allPatchesPresent) continue;

        const changed = await vcs.listCommitPaths?.(commit);
        if (!changed) {
            unreadableCommit = commit;
            continue;
        }
        const changedSet = new Set(changed);
        if (!changedSet.has(toRepoRelative(input.reviewPath))) continue;
        if (!deliveryPaths.some((file) => changedSet.has(file))) continue;
        matches.push(commit);
    }

    if (matches.length > 1) {
        return {
            revision: null,
            lookup: 'ambiguous',
            diagnostic: `${String(matches.length)} 个提交同时满足派生条件，需人工确认`,
        };
    }
    if (unreadableCommit) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: `提交 ${unreadableCommit.slice(0, 12)} 变更路径或父提交信息不可读（可能输出截断），无法证明批准提交唯一性`,
        };
    }
    if (shallowSkipped) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: '浅克隆缺少父提交对象，无法证明批准提交唯一性',
        };
    }
    if (matches.length === 1 && matches[0] !== undefined)
        return { revision: matches[0], lookup: 'found' };
    return { revision: null, lookup: 'unknown', diagnostic: '历史中未找到满足条件的批准提交' };
}

export async function deriveSvnApprovalCommit(
    vcs: VcsAdapter,
    input: ApprovalDeriveInput,
): Promise<ApprovalCommitLookup> {
    const relativeUrl = await svn(vcs.root, ['info', '--show-item', 'relative-url', '--', '.']);
    const prefix = relativeUrl.code === 0 ? relativeUrl.stdout.trim() : '';
    if (!prefix.startsWith('^/')) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: `无法读取 SVN 仓库相对 URL，不能精确匹配路径：${describeProcess(relativeUrl)}`,
        };
    }
    const deliveryPaths = (
        input.approvedPatchPaths && input.approvedPatchPaths.length > 0
            ? input.approvedPatchPaths
            : input.targetFiles
    )
        .map(toRepoRelative)
        .filter(Boolean);
    const targetRepoPaths = deliveryPaths.map((target) => svnRepoPath(prefix, target));

    const reviewRepoPath = svnRepoPath(prefix, input.reviewPath);
    const probe = await vcs.getCommitProbe([input.reviewPath]);
    const targetApproval =
        input.approval ??
        extractReviewApproval(probe ? await vcs.readFileAt(probe, input.reviewPath) : null);
    if (!targetApproval) {
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: '无法读取已批准快照，无法派生业务提交',
        };
    }

    const expectedKey = approvalIdentityKey(targetApproval);
    const normalizedReview = toRepoRelative(input.reviewPath);
    const dir = normalizedReview.includes('/')
        ? normalizedReview.slice(0, normalizedReview.lastIndexOf('/'))
        : normalizedReview;
    const upperRev = probe ?? (await vcs.getCurrentBase()) ?? 'HEAD';
    const dirTarget = dir.includes('@') ? `${dir}@` : dir;
    const log = await svn(vcs.root, ['log', '-v', '--xml', '-r', `${upperRev}:1`, '--', dirTarget]);
    if (log.code !== 0 || log.truncated)
        return {
            revision: null,
            lookup: 'unknown',
            diagnostic: `svn log 不可读：${describeProcess(log)}`,
        };

    const entries = [...log.stdout.matchAll(/<logentry\s+revision="(\d+)"[\s\S]*?<\/logentry>/g)];
    const matches: string[] = [];
    for (const entry of entries) {
        const revision = entry[1] ?? '';
        const body = entry[0] ?? '';
        const paths = [
            ...body.matchAll(/<path\b[^>]*\baction="([AMDR])"[^>]*>([^<]+)<\/path>/g),
        ].map((match) => ({
            action: match[1] ?? '',
            path: decodeSvnPath(decodeXmlEntities((match[2] ?? '').trim())),
        }));
        const reviewModified = paths.some(
            (item) => (item.action === 'M' || item.action === 'R') && item.path === reviewRepoPath,
        );
        const touchesTarget = targetRepoPaths.some((target) =>
            paths.some((item) => item.path === target),
        );
        if (reviewModified && touchesTarget) matches.push(revision);
    }

    const verified: string[] = [];
    let transientReadFailure: string | null = null;
    for (const revision of matches) {
        const reviewTextAtCommit = await vcs.readFileAt(revision, input.reviewPath);
        if (reviewTextAtCommit === null) {
            // 该版本在 svn log 中已确认修改/替换了 review.md，读取失败多为瞬时错误，保守返回 unknown。
            transientReadFailure = `无法读取 SVN r${revision} 的 ${input.reviewPath}`;
            continue;
        }
        const currentApproval = extractReviewApproval(reviewTextAtCommit);
        if (!currentApproval || approvalIdentityKey(currentApproval) !== expectedKey) continue;
        const prevRev = Number(revision) - 1;
        if (prevRev >= 1) {
            const parentText = await vcs.readFileAt(String(prevRev), input.reviewPath);
            if (parentText === null) {
                // M/R 修订在父版本应存在历史文件，读取失败时保守判定历史不可读而非假定父提交无批准。
                const prevTarget = toRepoRelative(input.reviewPath);
                const rootUrlRes = await svn(vcs.root, ['info', '--show-item', 'url', '--', '.']);
                const rootUrl =
                    rootUrlRes.code === 0 ? rootUrlRes.stdout.trim().replace(/\/$/, '') : '';
                const probeTarget = rootUrl
                    ? `${rootUrl}/${prevTarget.split('/').map(encodeURIComponent).join('/')}@${String(prevRev)}`
                    : `${prevTarget}@${String(prevRev)}`;
                const infoRes = await svn(vcs.root, [
                    'info',
                    '-r',
                    String(prevRev),
                    '--',
                    probeTarget,
                ]);
                const notFound =
                    infoRes.code !== 0 &&
                    /W160013|E160013|W170000|E170000|E200009|non-existent in revision|Unable to find repository location/i.test(
                        infoRes.stderr,
                    );
                if (!notFound) {
                    transientReadFailure = `无法读取 SVN 父版本 r${String(prevRev)} 的 ${input.reviewPath}`;
                    continue;
                }
            }
            const parentApproval = extractReviewApproval(parentText);
            if (parentApproval && approvalIdentityKey(parentApproval) === expectedKey) continue;
        }
        const expectedPatchesAtCommit = patchPathsFromReviewText(
            input.reviewPath,
            reviewTextAtCommit,
            input.patchPaths,
        );
        let allPatchesPresent = true;
        for (const patchFile of expectedPatchesAtCommit) {
            const patchText = await vcs.readFileAt(revision, patchFile);
            if (patchText === null) {
                // 区分路径确实不存在与瞬时读取异常：优先按远端 URL@rev 探测（与 readFileAt 一致）
                const target = toRepoRelative(patchFile);
                const rootUrlRes = await svn(vcs.root, ['info', '--show-item', 'url', '--', '.']);
                const probeTarget =
                    rootUrlRes.code === 0 && rootUrlRes.stdout.trim()
                        ? `${rootUrlRes.stdout.trim().replace(/\/$/, '')}/${target.split('/').map(encodeURIComponent).join('/')}@${revision}`
                        : `${target}@${revision}`;
                const probeExist = await svn(vcs.root, ['info', '-r', revision, '--', probeTarget]);
                if (
                    probeExist.code !== 0 &&
                    !/W155010|E155010|E160013|E170000|E200009|was not found|does not exist/i.test(
                        probeExist.stderr,
                    )
                ) {
                    transientReadFailure = `无法核验 SVN r${revision} 的补丁 ${patchFile}：${describeProcess(probeExist)}`;
                }
                allPatchesPresent = false;
                break;
            }
        }
        if (!allPatchesPresent) continue;
        verified.push(revision);
    }

    if (transientReadFailure) {
        return { revision: null, lookup: 'unknown', diagnostic: transientReadFailure };
    }
    if (verified.length === 1) return { revision: verified[0] ?? null, lookup: 'found' };
    if (verified.length > 1)
        return {
            revision: null,
            lookup: 'ambiguous',
            diagnostic: `${String(verified.length)} 个提交同时满足派生条件，需人工确认`,
        };
    return { revision: null, lookup: 'unknown', diagnostic: '路径历史中未找到满足条件的批准提交' };
}
