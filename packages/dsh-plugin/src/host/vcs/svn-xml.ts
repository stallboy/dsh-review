/**
 * SVN XML 轻量结构化解析器与公共 SVN 辅助原语：
 * - 统一支持属性、自闭合标签、文本节点与 XML 实体解码，淘汰散落在 6 个文件中的脆弱正则；
 * - 集中维护 svnPeg()、joinSvnUrl()、SVN 错误码分类器及 SVN 仓库绑定读取。
 */

import { runProcessBuffer } from '../runtime/shell.js';
import { ProcessTreeNotStoppedError } from '../runtime/errors.js';

const MAX_XML_OUTPUT_BYTES = 8 * 1024 * 1024;
const SVN_XML_TIMEOUT_MS = 180_000;

export function decodeXmlEntities(value: string): string {
    return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (entity, name: string) => {
        const lower = name.toLowerCase();
        if (lower === 'amp') return '&';
        if (lower === 'lt') return '<';
        if (lower === 'gt') return '>';
        if (lower === 'quot') return '"';
        if (lower === 'apos') return "'";
        if (lower.startsWith('#x')) {
            const cp = Number.parseInt(lower.slice(2), 16);
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : entity;
        }
        if (lower.startsWith('#')) {
            const cp = Number.parseInt(lower.slice(1), 10);
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : entity;
        }
        return entity;
    });
}

/** 轻量解析 XML 标签属性列表（同时兼容双引号与单引号，并自动解码 XML 实体）。 */
export function parseXmlAttributes(attrText: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let match: RegExpExecArray | null;
    for (;;) {
        match = re.exec(attrText);
        if (!match) break;
        const key = match[1];
        if (!key) continue;
        attrs[key] = decodeXmlEntities(match[2] ?? match[3] ?? '');
    }
    return attrs;
}

/** SVN 含 `@` 路径防 peg-revision 误解析。 */
export function svnPeg(target: string): string {
    return target.includes('@') ? `${target}@` : target;
}

/** 安全拼接 SVN 远端根 URL 与仓库相对路径（统一去尾斜杠与逐段编码）。 */
export function joinSvnUrl(rootUrl: string, relPath: string, revision?: string): string {
    const base = rootUrl.trim().replace(/\/+$/, '');
    const normalized = relPath.trim().replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '');
    const encoded = normalized
        ? normalized
              .split('/')
              .map((seg) => encodeURIComponent(seg))
              .join('/')
        : '';
    const joined = encoded ? `${base}/${encoded}` : base;
    return revision ? `${joined}@${revision}` : joined;
}

export function isSvnNotFoundStderr(stderr: string): boolean {
    return /W155010|E155010|W160013|E160013|W170000|E170000|E200009|E155007|was not found|does not exist|non-existent in revision|Unable to find repository location/i.test(
        stderr,
    );
}

export function isSvnOutOfDateStderr(stderr: string): boolean {
    return /E155011|E160028|E160042|E170004|out of date|File already exists|Transaction is out of date|conflict/i.test(
        stderr,
    );
}

export interface SvnStatusXmlEntry {
    path: string;
    item: string;
    props: string;
    revision?: string;
    copied?: boolean;
    treeConflicted?: boolean;
}

/** 解析 `svn status --xml` 中的全部 `<entry>` 节点（兼容自闭合 `<wc-status .../>`）。 */
export function parseSvnStatusXml(xml: string): SvnStatusXmlEntry[] {
    const entries: SvnStatusXmlEntry[] = [];
    const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
    let match: RegExpExecArray | null;
    for (;;) {
        match = entryRe.exec(xml);
        if (!match) break;
        const attrs = parseXmlAttributes(match[1] ?? '');
        const body = match[2] ?? '';
        const rawPath = attrs['path'];
        if (!rawPath) continue;
        const wcMatch = /<wc-status\b([^>]*?)\/?\s*>/i.exec(body);
        const wcAttrs = wcMatch ? parseXmlAttributes(wcMatch[1] ?? '') : {};
        entries.push({
            path: rawPath.replaceAll('\\', '/').replace(/^\.\//, ''),
            item: wcAttrs['item'] ?? '',
            props: wcAttrs['props'] ?? 'none',
            ...(wcAttrs['revision'] ? { revision: wcAttrs['revision'] } : {}),
            ...(wcAttrs['copied'] === 'true' ? { copied: true } : {}),
            ...(wcAttrs['tree-conflicted'] === 'true' ? { treeConflicted: true } : {}),
        });
    }
    return entries;
}

export interface SvnTargetProperties {
    path: string;
    properties: Map<string, string>;
}

/** 解析 `svn proplist --xml --verbose`，同时兼容 `<property name="..."/>` 自闭合空属性与常规属性。 */
export function parseSvnProplistXml(xml: string): SvnTargetProperties[] {
    const targets: SvnTargetProperties[] = [];
    const targetRe = /<target\b([^>]*)>([\s\S]*?)<\/target>/g;
    let targetMatch: RegExpExecArray | null;
    for (;;) {
        targetMatch = targetRe.exec(xml);
        if (!targetMatch) break;
        const tAttrs = parseXmlAttributes(targetMatch[1] ?? '');
        const targetPath = (tAttrs['path'] ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
        const body = targetMatch[2] ?? '';
        const props = new Map<string, string>();
        const propRe = /<property\b([^>]*?)(?:\/>|>([\s\S]*?)<\/property>)/g;
        let propMatch: RegExpExecArray | null;
        for (;;) {
            propMatch = propRe.exec(body);
            if (!propMatch) break;
            const pAttrs = parseXmlAttributes(propMatch[1] ?? '');
            const name = pAttrs['name'];
            if (!name) continue;
            props.set(name, decodeXmlEntities(propMatch[2] ?? ''));
        }
        targets.push({ path: targetPath, properties: props });
    }
    return targets;
}

export interface SvnInfoXmlEntry {
    path: string;
    revision: string;
    kind: string;
    url?: string;
    relativeUrl?: string;
    uuid?: string;
    wcrootAbspath?: string;
    schedule?: string;
    lastChangedRevision?: string;
}

/** 解析 `svn info --xml`（支持多目标 / `-R` 返回的多个 `<entry>`）。 */
export function parseSvnInfoXml(xml: string): SvnInfoXmlEntry[] {
    const entries: SvnInfoXmlEntry[] = [];
    const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
    let match: RegExpExecArray | null;
    for (;;) {
        match = entryRe.exec(xml);
        if (!match) break;
        const attrs = parseXmlAttributes(match[1] ?? '');
        const body = match[2] ?? '';
        const textTag = (tag: string): string | undefined => {
            const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body);
            return m?.[1] !== undefined ? decodeXmlEntities(m[1].trim()) : undefined;
        };
        const commitMatch = /<commit\b([^>]*)>/i.exec(body);
        const commitAttrs = commitMatch ? parseXmlAttributes(commitMatch[1] ?? '') : {};
        entries.push({
            path: (attrs['path'] ?? '').replaceAll('\\', '/'),
            revision: attrs['revision'] ?? '',
            kind: attrs['kind'] ?? '',
            ...(textTag('url') !== undefined ? { url: textTag('url') } : {}),
            ...(textTag('relative-url') !== undefined
                ? { relativeUrl: textTag('relative-url') }
                : {}),
            ...(textTag('uuid') !== undefined ? { uuid: textTag('uuid') } : {}),
            ...(textTag('wcroot-abspath') !== undefined
                ? { wcrootAbspath: textTag('wcroot-abspath') }
                : {}),
            ...(textTag('schedule') !== undefined ? { schedule: textTag('schedule') } : {}),
            ...(commitAttrs['revision'] ? { lastChangedRevision: commitAttrs['revision'] } : {}),
        });
    }
    return entries;
}

export interface SvnLogXmlEntry {
    revision: string;
    author: string;
    date: string;
    msg: string;
    paths: Array<{ action: string; path: string; kind?: string }>;
}

/** 解析 `svn log -v --xml` 输出。 */
export function parseSvnLogXml(xml: string): SvnLogXmlEntry[] {
    const entries: SvnLogXmlEntry[] = [];
    const entryRe = /<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g;
    let match: RegExpExecArray | null;
    for (;;) {
        match = entryRe.exec(xml);
        if (!match) break;
        const attrs = parseXmlAttributes(match[1] ?? '');
        const body = match[2] ?? '';
        const textTag = (tag: string): string => {
            const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body);
            return m?.[1] !== undefined ? decodeXmlEntities(m[1].trim()) : '';
        };
        const paths: Array<{ action: string; path: string; kind?: string }> = [];
        const pathRe = /<path\b([^>]*)>([\s\S]*?)<\/path>/g;
        let pathMatch: RegExpExecArray | null;
        for (;;) {
            pathMatch = pathRe.exec(body);
            if (!pathMatch) break;
            const pAttrs = parseXmlAttributes(pathMatch[1] ?? '');
            const action = pAttrs['action'] ?? '';
            const rawPath = decodeXmlEntities((pathMatch[2] ?? '').trim());
            if (!rawPath) continue;
            paths.push({
                action,
                path: rawPath,
                ...(pAttrs['kind'] ? { kind: pAttrs['kind'] } : {}),
            });
        }
        entries.push({
            revision: attrs['revision'] ?? '',
            author: textTag('author'),
            date: textTag('date'),
            msg: textTag('msg'),
            paths,
        });
    }
    return entries;
}

export const SVN_APPROVAL_SOURCE = 'svn_approval_source';

export interface SvnApprovalBinding {
    uuid: string;
    relativeUrl: string;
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

/** 读取当前 SVN 工作副本的仓库 UUID 与相对分支路径绑定（供审批与影子 Git 共同使用）。 */
export async function readSvnApprovalBinding(
    root: string,
    signal?: AbortSignal,
): Promise<SvnApprovalBinding | null> {
    const result = await runProcessBuffer(
        'svn',
        ['--non-interactive', 'info', '--xml', '--', '.'],
        {
            cwd: root,
            timeoutMs: SVN_XML_TIMEOUT_MS,
            maxBytes: MAX_XML_OUTPUT_BYTES,
            killTreeOnExit: true,
            fastLeafProcess: true,
            ...(signal ? { signal } : {}),
        },
    );
    if (result.processTreeStopped === false) {
        throw new ProcessTreeNotStoppedError('命令进程树未确认停止：svn');
    }
    if (result.overflowed) throw new Error('命令输出超出大小上限：svn');
    if (result.timedOut) throw new Error('命令执行超时：svn');
    if (result.aborted) throw new Error('命令已取消：svn');
    if (result.error) throw new Error(result.error);
    if (result.code !== 0) {
        throw new Error(result.stderr.trim() || `svn 退出码 ${String(result.code)}`);
    }
    const info = parseSvnInfoXml(result.stdout.toString('utf8'))[0];
    if (!info?.uuid || !info.relativeUrl || !info.revision || !info.kind) return null;
    return { uuid: info.uuid, relativeUrl: info.relativeUrl };
}
