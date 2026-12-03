import type { VcsAdapter } from './vcs/index.js';
import path from 'node:path';
import { auditFiles, AuditFilesRollbackError, type StagePublishFile } from './store/audit-files.js';
import { isRepoRelativePath, MONTH_PATTERN, SLUG_PATTERN } from './domain/invariants.js';
import { parseReviewMarkdown } from './store/frontmatter.js';
import { runProcess } from './runtime/shell.js';
import type { AuditType } from './domain/types.js';
import { AuditStopUnknown } from './audit-stage-runner.js';

export interface StageCandidate {
    id: string;
    title: string;
    patch: string;
    review: string;
    expectedReview?: string;
    patches?: Record<string, string>;
    proposal?: {
        optionId: string;
        auditType: AuditType;
        commands: string[];
        confidence: number;
        tradeoff: string;
        humanDecisions: string[];
    };
}

export function validSourcePath(file: string): boolean {
    return (
        isRepoRelativePath(file) &&
        !/[\\:\r\n\0]/.test(file) &&
        !file
            .split('/')
            .some((part) => /^\.(?:ai-review|git|svn|dsh|claude|codex|tmp)$/i.test(part))
    );
}

export function withinScope(scope: string, file: string): boolean {
    return !scope || scope === '.' || scope === file || file.startsWith(`${scope}/`);
}

export async function compatibleAuditBase(
    vcs: VcsAdapter,
    base: string,
    svnUrl?: string,
): Promise<boolean> {
    if (svnUrl && (await readSvnAuditUrl(vcs.root).catch(() => null)) !== svnUrl) return false;
    const current = await vcs.getCurrentBase();
    return (
        current === base ||
        (current !== null && (await vcs.businessChangesBetween(base, current))?.length === 0)
    );
}

async function auditVcs(
    command: 'git' | 'svn',
    root: string,
    args: string[],
    signal: AbortSignal,
    maximum: number,
): Promise<string> {
    const result = await runProcess(command, args, {
        cwd: root,
        signal,
        timeoutMs: 90_000,
        maxBytes: maximum,
        killTreeOnExit: true,
    });
    if (result.processTreeStopped === false)
        throw new AuditStopUnknown(`${command} 阶段进程树未确认停止`);
    if (result.timedOut || result.aborted) throw new AuditStopUnknown(`${command} 阶段取消或超时`);
    if (result.code !== 0 || Buffer.byteLength(result.stdout) >= maximum) {
        throw new Error(
            `阶段版本控制操作失败：${command} ${command === 'svn' ? (args[1] ?? '') : (args[4] ?? '')}`,
        );
    }
    return result.stdout;
}

export async function readSvnAuditUrl(
    root: string,
    signal = AbortSignal.timeout(30_000),
): Promise<string> {
    const url = (
        await auditVcs(
            'svn',
            root,
            ['--non-interactive', 'info', '--show-item', 'url', '--', '.'],
            signal,
            16 * 1024,
        )
    ).trim();
    if (!url) throw new Error('无法确定 SVN 固定基线的目录');
    return url;
}

export function oneLine(text: string): string {
    return text
        .trim()
        .replace(/[\r\n]+/g, ' ')
        .replace(/[<>]/g, '')
        .slice(0, 800);
}

export type StageSeal = Record<string, string>;

export async function createArtifactDirectory(root: string, relative: string): Promise<string> {
    const result = await auditFiles(root, { op: 'mkdir', paths: [relative] });
    if (!result.directory) throw new Error('审查产物目录创建失败');
    return result.directory;
}

/** 清理子阶段误写到 `.ai-review/audits/<auditId>/` 根目录的非目录文件（保留 `evidence/` 等合法子目录，拒绝符号链接，遵循 I12）。 */
export async function cleanAuditRootFiles(root: string, auditId: string): Promise<string[]> {
    const result = await auditFiles(root, {
        op: 'cleanAuditRoot',
        paths: [`.ai-review/audits/${auditId}`],
    });
    return result.removedFiles ?? [];
}

export async function publishStageArtifacts(
    root: string,
    reportPath: string,
    report: string,
    candidates: StageCandidate[],
    seal: (manifest: StageSeal) => Promise<void>,
    options?: { workerTimeoutMs?: number },
): Promise<void> {
    const artifacts = new Map<string, string>([[reportPath, report]]);
    const replacements = new Map<string, string>();
    const evidenceDirs = [`${path.posix.dirname(reportPath)}/evidence`];
    const existingPatches: string[] = [];

    for (const item of candidates) {
        const [month, slug] = item.id.split('/');
        if (!month || !slug || !MONTH_PATTERN.test(month) || !SLUG_PATTERN.test(slug)) {
            throw new Error(`问题目录 ID 非法（slug 必须为小写 ASCII）：${item.id}`);
        }
        const dir = `.ai-review/${item.id}`;
        artifacts.set(`${dir}/review.md`, item.review);
        if (item.expectedReview !== undefined)
            replacements.set(`${dir}/review.md`, item.expectedReview);
        if (item.patches) {
            for (const [name, text] of Object.entries(item.patches)) {
                if (!/^\d{3,}\.patch$/.test(name)) throw new Error('补丁文件编号无效');
                artifacts.set(`${dir}/${name}`, text);
            }
        } else if (item.patch) {
            artifacts.set(`${dir}/001.patch`, item.patch);
        }
        evidenceDirs.push(`${dir}/evidence`);
        if (item.expectedReview) {
            const before = parseReviewMarkdown(item.expectedReview).meta;
            for (const patch of before.patches) {
                existingPatches.push(`${dir}/${patch.patch}`);
            }
        }
    }

    const files: StagePublishFile[] = [...artifacts].map(([filePath, content]) => {
        const previous = replacements.get(filePath);
        return previous !== undefined
            ? { path: filePath, content, expectedText: previous }
            : { path: filePath, content };
    });

    let published: Awaited<ReturnType<typeof auditFiles>>;
    try {
        published = await auditFiles(root, {
            op: 'publishStage',
            paths: [],
            stagePublish: { files, evidenceDirs, existingPatches },
            ...(options?.workerTimeoutMs !== undefined
                ? { timeoutMs: options.workerTimeoutMs }
                : {}),
        });
    } catch (error) {
        if (error instanceof AuditFilesRollbackError) {
            throw new AuditStopUnknown(error.message);
        }
        throw error;
    }

    const manifest = published.manifest ?? {};
    try {
        await seal(manifest);
    } catch (error) {
        try {
            await auditFiles(root, {
                op: 'rollbackStage',
                paths: [],
                stageRollback: {
                    writtenFiles: published.writtenFiles ?? [],
                    createdDirs: published.createdDirs ?? [],
                },
                ...(options?.workerTimeoutMs !== undefined
                    ? { timeoutMs: options.workerTimeoutMs }
                    : {}),
            });
        } catch {
            throw new AuditStopUnknown('评审产物发布失败且无法确认清理');
        }
        throw error;
    }
}

export async function assertStageArtifacts(
    root: string,
    manifest: StageSeal,
    issueIds: string[],
): Promise<void> {
    const declared = Object.keys(manifest)
        .filter((file) => /^\.ai-review\/\d{4}-\d{2}\/[a-z0-9][a-z0-9._-]*\/review\.md$/.test(file))
        .map((file) => file.slice(11, -10))
        .sort();
    if (declared.join('\0') !== [...issueIds].sort().join('\0')) {
        throw new Error('收尾问题清单与本轮发布的清单不符');
    }
    await auditFiles(root, {
        op: 'assertStage',
        paths: [],
        stageAssert: { manifest },
    });
}
