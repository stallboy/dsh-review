import { isRepoRelativePath } from './invariants.js';
import { runProcessBuffer } from './shell.js';
import type { PatchEntry } from '@dsh-review/protocol';
import type { VcsAdapter } from './vcs.js';

const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 180_000;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const SVN_APPROVAL_SOURCE = 'svn_approval_source';

export interface SvnApprovalBinding {
    uuid: string;
    relativeUrl: string;
}


async function command(
    exe: string,
    args: string[],
    cwd: string,
    signal?: AbortSignal,
): Promise<Buffer> {
    const result = await runProcessBuffer(exe, args, {
        cwd,
        timeoutMs: COMMAND_TIMEOUT_MS,
        maxBytes: MAX_INPUT_BYTES,
        killTreeOnExit: true,
        ...(signal ? { signal } : {}),
    });
    if (result.processTreeStopped === false) throw new Error(`命令进程树未确认停止：${exe}`);
    if (result.overflowed) throw new Error(`命令输出超出大小上限：${exe}`);
    if (result.timedOut) throw new Error(`命令执行超时：${exe}`);
    if (result.aborted) throw new Error(`命令已取消：${exe}`);
    if (result.error) throw new Error(result.error);
    if (result.code !== 0)
        throw new Error(result.stderr.trim() || `${exe} 退出码 ${String(result.code)}`);
    return result.stdout;
}

async function svn(root: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
    return command('svn', ['--non-interactive', ...args], root, signal);
}

function svnInfo(xml: string): (SvnApprovalBinding & { revision: string; kind: string }) | null {
    const entry = /<entry\b([^>]*)>/.exec(xml)?.[1] ?? '';
    const uuid = /<uuid>([0-9a-f-]+)<\/uuid>/i.exec(xml)?.[1];
    const relative = /<relative-url>([^<]+)<\/relative-url>/.exec(xml)?.[1];
    const revision = /\brevision="(\d+)"/.exec(entry)?.[1];
    const kind = /\bkind="([^"]+)"/.exec(entry)?.[1];
    if (!uuid || !relative || !revision || !kind) return null;
    const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return {
        uuid,
        relativeUrl: relative.replace(
            /&(amp|lt|gt|quot|apos);/g,
            (entity, key: string) => entities[key] ?? entity,
        ),
        revision,
        kind,
    };
}

export function svnApprovalBinding(value: unknown): SvnApprovalBinding | null {
    if (!value || typeof value !== 'object') return null;
    const obj = value as { uuid?: unknown; relative_url?: unknown; relativeUrl?: unknown };
    const relativeUrl = obj.relativeUrl ?? obj.relative_url;
    return typeof obj.uuid === 'string' &&
        /^[0-9a-f-]+$/i.test(obj.uuid) &&
        typeof relativeUrl === 'string' &&
        relativeUrl.startsWith('^/')
        ? { uuid: obj.uuid, relativeUrl }
        : null;
}

export function svnApprovalSourceMetadata(binding: SvnApprovalBinding): {
    uuid: string;
    relativeUrl: string;
} {
    return { uuid: binding.uuid, relativeUrl: binding.relativeUrl };
}

export async function readSvnApprovalBinding(
    root: string,
    signal?: AbortSignal,
): Promise<SvnApprovalBinding | null> {
    const info = svnInfo((await svn(root, ['info', '--xml', '--', '.'], signal)).toString('utf8'));
    return info && { uuid: info.uuid, relativeUrl: info.relativeUrl };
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
        // 核验现存已版本化目标路径均归属同一 SVN 仓库与非 switched 子树（放行新增/重命名/二进制/带属性文件）。
        const decodeRel = (value: string): string => {
            try {
                return decodeURIComponent(value);
            } catch {
                return value;
            }
        };
        const rootRel = decodeRel(binding.relativeUrl).replace(/\/$/, '');
        for (const file of files) {
            if (!isRepoRelativePath(file) || /[:\\\r\n\t\0]/.test(file)) {
                binding = null;
                break;
            }
            const workingTarget = file.includes('@') ? `${file}@` : file;
            const infoXml = await svn(vcs.root, ['info', '--xml', '--', workingTarget]).catch(
                () => null,
            );
            if (!infoXml) continue;
            const info = svnInfo(infoXml.toString('utf8'));
            if (!info) continue;
            const expectedPath = `${rootRel}/${file}`;
            if (info.uuid !== binding.uuid || decodeRel(info.relativeUrl) !== expectedPath) {
                binding = null;
                break;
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

