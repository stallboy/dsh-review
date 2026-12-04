/**
 * SVN 批准来源绑定与批量路径归属校验（AC-APPROVE-MERGE-01）：
 * - 复用 vcs/svn-xml.ts 的结构化 XML 解析与绑定原语；
 * - 批量分块执行 `svn info --xml`，避免按文件循环频繁创建短命子进程及新增文件非零探测。
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PatchEntry } from '@dsh-review/protocol';
import { isRepoRelativePath } from '../domain/invariants.js';
import { runProcessBuffer } from '../runtime/shell.js';
import type { VcsAdapter } from '../vcs/index.js';
import {
    SVN_APPROVAL_SOURCE,
    parseSvnInfoXml,
    readSvnApprovalBinding,
    svnApprovalBinding,
    svnApprovalSourceMetadata,
    svnPeg,
    type SvnApprovalBinding,
} from '../vcs/svn-xml.js';

export {
    SVN_APPROVAL_SOURCE,
    readSvnApprovalBinding,
    svnApprovalBinding,
    svnApprovalSourceMetadata,
    type SvnApprovalBinding,
};

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 180_000;
const SVN_INFO_BATCH_SIZE = 64;

function decodeRel(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export async function stampSvnApprovalSource(
    vcs: VcsAdapter,
    patchEntry: PatchEntry,
    files: string[],
): Promise<boolean> {
    if (vcs.type !== 'svn') return false;
    const previous = patchEntry.svnApprovalSource;
    let binding =
        (await vcs.getCurrentBase().catch(() => null)) === patchEntry.baseRevision
            ? await readSvnApprovalBinding(vcs.root).catch(() => null)
            : null;

    if (binding && files.length > 0) {
        const rootRel = decodeRel(binding.relativeUrl).replace(/\/$/, '');
        const existingFiles: string[] = [];
        for (const file of files) {
            if (!isRepoRelativePath(file) || /[:\\\r\n\t\0]/.test(file)) {
                binding = null;
                break;
            }
            if (existsSync(path.join(vcs.root, file))) {
                existingFiles.push(file);
            }
        }

        if (binding && existingFiles.length > 0) {
            for (let i = 0; i < existingFiles.length && binding; i += SVN_INFO_BATCH_SIZE) {
                const batch = existingFiles.slice(i, i + SVN_INFO_BATCH_SIZE);
                const result = await runProcessBuffer(
                    'svn',
                    ['--non-interactive', 'info', '--xml', '--', ...batch.map(svnPeg)],
                    {
                        cwd: vcs.root,
                        timeoutMs: COMMAND_TIMEOUT_MS,
                        maxBytes: MAX_INPUT_BYTES,
                        killTreeOnExit: true,
                    },
                ).catch(() => null);
                if (
                    !result ||
                    result.processTreeStopped === false ||
                    result.timedOut ||
                    result.aborted
                ) {
                    continue;
                }
                const entries = parseSvnInfoXml(result.stdout.toString('utf8'));
                for (const entry of entries) {
                    if (!entry.uuid || !entry.relativeUrl) continue;
                    const normalizedPath = entry.path.replace(/^\.\//, '');
                    const expectedPath = `${rootRel}/${normalizedPath}`;
                    if (
                        entry.uuid !== binding.uuid ||
                        decodeRel(entry.relativeUrl) !== expectedPath
                    ) {
                        binding = null;
                        break;
                    }
                }
            }
        }
    }

    if (binding) {
        const metadata = svnApprovalSourceMetadata(binding);
        patchEntry.svnApprovalSource = metadata;
        return JSON.stringify(previous) !== JSON.stringify(metadata);
    }
    if (!patchEntry.svnApprovalSource) return false;
    delete patchEntry.svnApprovalSource;
    return true;
}
