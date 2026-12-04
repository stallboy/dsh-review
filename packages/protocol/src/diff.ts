/**
 * 前后端共享的纯 TypeScript 统一差异解析、安全补丁元数据提取、并排视图构造、行内评论锚点重定位与安全外链校验。
 * 零运行时依赖（仅标准 TextEncoder/TextDecoder），可同时在 Node、plugin client（esbuild IIFE）与 central web（Vite）中直接复用。
 */

import type { ReviewComment } from './domain.js';
import type { PatchFileStat, PatchStats } from './views.js';

/** 统一差异中单行的语义类型：上下文、新增、删除或 hunk/二进制元信息行。 */
export type UnifiedDiffLineKind = 'context' | 'add' | 'del' | 'meta';

/** `parseUnifiedDiff` 解析出的单行差异数据，供 Web 差异视图（`Diff`）与评论锚点构造使用。 */
export interface UnifiedDiffLine {
    kind: UnifiedDiffLineKind;
    oldNo: number | null;
    newNo: number | null;
    text: string;
}

/** `parseUnifiedDiff` 解析出的单文件差异块，供 Web 差异渲染与行内评论分区复用。 */
export interface UnifiedDiffFile {
    path: string;
    lines: UnifiedDiffLine[];
    binary: boolean;
}

/** `buildSplitRows` 生成的并排差异表格行，供 Web 并排 Diff 视图直接渲染。 */
export interface UnifiedSplitRow {
    kind: 'meta' | 'pair';
    meta: UnifiedDiffLine | null;
    left: UnifiedDiffLine | null;
    right: UnifiedDiffLine | null;
}

/** `relocateInlineComments` 算出的行内评论重定位目标位置（跨补丁行号漂移时使用）。 */
export interface RelocatedAnchor {
    side: 'LEFT' | 'RIGHT';
    line: number;
}

/**
 * `parsePatchMetadata` 从补丁文本提取的安全元数据包。
 * 主要供插件 Host（`dsh-plugin/host/patch`）执行补丁统计、越界路径拦截与非法文件模式校验。
 */
export interface ParsedPatchMetadata {
    stats: PatchStats;
    /** 包含重命名/复制的源与目标、删除路径、二进制双侧路径与 SVN 属性变更路径，以便校验补丁触及的完整范围。 */
    paths: string[];
    /** 检测到的非普通文件模式（如 120000 符号链接、160000 子模块、svn:special），供安全校验拦截。 */
    unsafeModes: string[];
    binary: boolean;
}

/** 惰性 UTF-8 编解码：避免在未注入 TextEncoder/TextDecoder 全局的精简沙箱顶层加载阶段抛错。 */
function encodeUtf8(value: string): number[] {
    if (typeof TextEncoder !== 'undefined') {
        return [...new TextEncoder().encode(value)];
    }
    const bytes: number[] = [];
    for (let i = 0; i < value.length; i += 1) {
        let code = value.charCodeAt(i);
        if (code < 0x80) {
            bytes.push(code);
        } else if (code < 0x800) {
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                i += 1;
                code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
                bytes.push(
                    0xf0 | (code >> 18),
                    0x80 | ((code >> 12) & 0x3f),
                    0x80 | ((code >> 6) & 0x3f),
                    0x80 | (code & 0x3f),
                );
                continue;
            }
            bytes.push(0xef, 0xbf, 0xbd);
        } else {
            bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        }
    }
    return bytes;
}

function decodeUtf8(bytes: readonly number[]): string {
    if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder().decode(new Uint8Array(bytes));
    }
    let pct = '';
    for (const b of bytes) pct += `%${b.toString(16).padStart(2, '0')}`;
    try {
        return decodeURIComponent(pct);
    } catch {
        return bytes.map((b) => String.fromCharCode(b)).join('');
    }
}

/** Git 的八进制转义表示 UTF-8 字节，须先还原字节序列再整体按 UTF-8 解码。 */
export function unquoteGitPath(raw: string, gitPaths = false): string {
    const withoutTab = raw.split('\t')[0] ?? '';
    let name = withoutTab.trim();
    if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
        const inner = name.slice(1, -1);
        const bytes: number[] = [];
        const escapes: Record<string, number> = {
            a: 7,
            b: 8,
            t: 9,
            n: 10,
            v: 11,
            f: 12,
            r: 13,
            '"': 34,
            '\\': 92,
        };
        for (let index = 0; index < inner.length; index += 1) {
            const char = inner[index] ?? '';
            if (char !== '\\') {
                const cp = inner.codePointAt(index);
                if (cp === undefined) break;
                const symbol = String.fromCodePoint(cp);
                bytes.push(...encodeUtf8(symbol));
                if (cp > 0xffff) index += 1;
                continue;
            }
            const next = inner[index + 1];
            if (next === undefined) break;
            const octal = /^[0-7]{3}/.exec(inner.slice(index + 1));
            if (octal) {
                bytes.push(Number.parseInt(octal[0], 8));
                index += 3;
                continue;
            }
            const esc = escapes[next];
            if (esc !== undefined) {
                bytes.push(esc);
                index += 1;
            } else {
                const cp = inner.codePointAt(index + 1);
                if (cp === undefined) break;
                const symbol = String.fromCodePoint(cp);
                bytes.push(...encodeUtf8(symbol));
                index += cp > 0xffff ? 2 : 1;
            }
        }
        name = decodeUtf8(bytes);
    }
    if (!gitPaths) return name;
    return name.startsWith('a/') || name.startsWith('b/') ? name.slice(2) : name;
}

function readQuotedToken(text: string, start: number): { token: string; end: number } | null {
    if (text[start] !== '"') return null;
    let index = start + 1;
    while (index < text.length) {
        if (text[index] === '\\') {
            index += 2;
            continue;
        }
        if (text[index] === '"') return { token: text.slice(start, index + 1), end: index + 1 };
        index += 1;
    }
    return null;
}

/** 未加引号的路径可能含空格；同路径情形可按两侧等长精确定位分隔符。 */
function splitSamePath(value: string): string | null {
    const pathLength = (value.length - 5) / 2;
    if (!Number.isInteger(pathLength) || pathLength < 0) return null;
    const boundary = 2 + pathLength;
    if (value[boundary] !== ' ' || value.slice(boundary + 1, boundary + 3) !== 'b/') return null;
    const oldPath = value.slice(2, boundary);
    return value.slice(boundary + 3) === oldPath ? oldPath : null;
}

export function diffHeaderPaths(value: string): { oldPath: string; newPath: string } | null {
    const rest = value.trim();
    if (rest.startsWith('"')) {
        const first = readQuotedToken(rest, 0);
        if (!first) return null;
        let index = first.end;
        while (rest[index] === ' ') index += 1;
        const second = readQuotedToken(rest, index);
        return {
            oldPath: unquoteGitPath(first.token, true),
            newPath: unquoteGitPath(second ? second.token : rest.slice(index), true),
        };
    }
    if (!rest.startsWith('a/')) return null;
    const same = splitSamePath(rest);
    if (same !== null) return { oldPath: same, newPath: same };
    const quotedNew = rest.indexOf(' "b/');
    if (quotedNew > 0) {
        const second = readQuotedToken(rest, quotedNew + 1);
        if (second) {
            return {
                oldPath: unquoteGitPath(rest.slice(0, quotedNew), true),
                newPath: unquoteGitPath(second.token, true),
            };
        }
    }
    const boundary = rest.indexOf(' b/');
    if (boundary <= 0) return null;
    return {
        oldPath: unquoteGitPath(rest.slice(0, boundary), true),
        newPath: unquoteGitPath(rest.slice(boundary + 1), true),
    };
}

function parseBinaryFilesLine(
    line: string,
    gitPaths: boolean,
): { oldPath: string; newPath: string } | null {
    const match = /^Binary files (.+) differ$/.exec(line);
    if (!match?.[1]) return null;
    const body = match[1].trim();
    if (body.startsWith('"')) {
        const first = readQuotedToken(body, 0);
        if (!first) return null;
        const rest = body.slice(first.end);
        if (!rest.startsWith(' and ')) return null;
        const secondRaw = rest.slice(5).trim();
        const second = readQuotedToken(secondRaw, 0);
        return {
            oldPath: unquoteGitPath(first.token, gitPaths || /^"?a\//.test(first.token)),
            newPath: unquoteGitPath(
                second ? second.token : secondRaw,
                gitPaths || /^"?b\//.test(secondRaw),
            ),
        };
    }
    const quotedSep = body.indexOf(' and "');
    if (quotedSep > 0) {
        const leftRaw = body.slice(0, quotedSep).trim();
        const rightRaw = body.slice(quotedSep + 5).trim();
        return {
            oldPath: unquoteGitPath(leftRaw, gitPaths || leftRaw.startsWith('a/')),
            newPath: unquoteGitPath(rightRaw, gitPaths || /^"?b\//.test(rightRaw)),
        };
    }
    const sep = body.indexOf(' and ');
    if (sep <= 0) return null;
    const leftRaw = body.slice(0, sep).trim();
    const rightRaw = body.slice(sep + 5).trim();
    return {
        oldPath: unquoteGitPath(leftRaw, gitPaths || leftRaw.startsWith('a/')),
        newPath: unquoteGitPath(rightRaw, gitPaths || rightRaw.startsWith('b/')),
    };
}

export function parseHunkHeader(
    line: string,
): { oldStart: number; oldCount: number; newStart: number; newCount: number } | null {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) return null;
    return {
        oldStart: Number(match[1] ?? 0),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3] ?? 0),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
    };
}

/** Git base85 载荷行不含空白，且绝不以 '-' / '+' / '@' 开头，可用于精确界定二进制块边界。 */
const GIT_BINARY_PAYLOAD_LINE = /^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]+$/;

interface BinaryBlockState {
    inPayload: boolean;
    expectBlock: boolean;
}

/**
 * 共享 GIT binary patch 状态机推进器（供 parsePatchMetadata 与 parseUnifiedDiff 共用）：
 * 返回 true 表示当前行已被二进制块消费，返回 false 表示应回落至常规头行解析。
 */
function consumeBinaryBlockLine(state: BinaryBlockState, line: string): boolean {
    if (state.inPayload) {
        if (line === '') {
            state.inPayload = false;
            state.expectBlock = true;
            return true;
        }
        if (GIT_BINARY_PAYLOAD_LINE.test(line)) {
            return true;
        }
        state.inPayload = false;
        state.expectBlock = false;
    }
    if (state.expectBlock) {
        state.expectBlock = false;
        if (/^(?:literal|delta) \d+$/.test(line)) {
            state.inPayload = true;
            return true;
        }
    }
    return false;
}

function resetBinaryBlockState(state: BinaryBlockState): void {
    state.inPayload = false;
    state.expectBlock = false;
}

/**
 * 全仓唯一安全补丁元数据解析内核（零 Node 依赖）：
 * - 严格按 `GIT binary patch` → `literal|delta <n>` → 合法 base85 载荷行界定二进制块，遇到空行或非 base85 头行立即退出，杜绝后续补丁绕过禁止路径检查；
 * - 区分 Git（剥离 a/b 前缀）与 SVN `Index:`（保留原始路径，绝不误剥 a/b）；
 * - 完整提取重命名/复制双路径、`Binary files ... differ`、非普通文件模式（120000/160000）与 SVN `svn:special`。
 */
export function parsePatchMetadata(text: string): ParsedPatchMetadata {
    const entries = new Map<string, PatchFileStat>();
    const touched = new Set<string>();
    const unsafeModes = new Set<string>();
    let current: PatchFileStat | null = null;
    let binary = false;
    let inHunk = false;
    let oldRemaining = 0;
    let newRemaining = 0;
    const binaryState: BinaryBlockState = { inPayload: false, expectBlock: false };
    let inSvnPropertyBlock = false;
    let gitPaths = true;

    const noteTouched = (filePath: string | null): void => {
        if (filePath !== null && filePath.length > 0 && filePath !== '/dev/null')
            touched.add(filePath);
    };
    const checkMode = (mode: string): void => {
        if (mode !== '100644' && mode !== '100755') unsafeModes.add(mode);
    };

    for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
        const diffHeader = /^diff --git (.+)$/.exec(line);
        if (diffHeader) {
            gitPaths = true;
            inHunk = false;
            oldRemaining = 0;
            newRemaining = 0;
            resetBinaryBlockState(binaryState);
            inSvnPropertyBlock = false;
            const paths = diffHeaderPaths(diffHeader[1] ?? '');
            if (!paths) continue;
            noteTouched(paths.oldPath);
            noteTouched(paths.newPath);
            current = entries.get(paths.newPath) ?? {
                path: paths.newPath,
                additions: 0,
                deletions: 0,
                binary: false,
            };
            entries.set(paths.newPath, current);
            continue;
        }

        // GIT binary patch 载荷仅消费合法 base85 行；遇空行或非 base85 行立即退出并落回常规头解析，防止伪 literal/无空行绕过。
        if (consumeBinaryBlockLine(binaryState, line)) {
            continue;
        }

        const indexHeader = /^Index: (.+)$/.exec(line);
        if (indexHeader) {
            gitPaths = false;
            inHunk = false;
            oldRemaining = 0;
            newRemaining = 0;
            inSvnPropertyBlock = false;
            const filePath = unquoteGitPath(indexHeader[1] ?? '', false);
            noteTouched(filePath);
            current = entries.get(filePath) ?? {
                path: filePath,
                additions: 0,
                deletions: 0,
                binary: false,
            };
            entries.set(filePath, current);
            continue;
        }

        const hunkHeader = parseHunkHeader(line);
        if (hunkHeader) {
            inSvnPropertyBlock = false;
            oldRemaining = hunkHeader.oldCount;
            newRemaining = hunkHeader.newCount;
            inHunk = oldRemaining > 0 || newRemaining > 0;
            continue;
        }

        // 变更正文可能出现以 --- 或 +++ 开头的行；仅在当前 hunk 剩余行数内消费，避免多文件纯 Unified Diff 逃逸。
        if (inHunk) {
            if (line.startsWith('\\')) {
                continue;
            }
            if (line.startsWith('+')) {
                if (current) current.additions += 1;
                if (newRemaining > 0) newRemaining -= 1;
            } else if (line.startsWith('-')) {
                if (current) current.deletions += 1;
                if (oldRemaining > 0) oldRemaining -= 1;
            } else if (
                line.startsWith(' ') ||
                (line === '' && oldRemaining > 0 && newRemaining > 0)
            ) {
                if (oldRemaining > 0) oldRemaining -= 1;
                if (newRemaining > 0) newRemaining -= 1;
            } else {
                inHunk = false;
                oldRemaining = 0;
                newRemaining = 0;
            }
            if (inHunk) {
                if (oldRemaining <= 0 && newRemaining <= 0) inHunk = false;
                continue;
            }
        }

        const svnPropHeader = /^Property changes on: (.+)$/.exec(line);
        if (svnPropHeader) {
            inSvnPropertyBlock = true;
            const propPath = unquoteGitPath(svnPropHeader[1] ?? '', false);
            noteTouched(propPath);
            continue;
        }
        if (inSvnPropertyBlock) {
            const propMutation = /^(?:Added|Modified|Deleted): (.+)$/.exec(line);
            if (propMutation) {
                const propName = (propMutation[1] ?? '').trim();
                if (propName.toLowerCase() === 'svn:special') {
                    unsafeModes.add('svn:special');
                }
                continue;
            }
            if (line.startsWith('--- ') || line.startsWith('+++ ')) {
                inSvnPropertyBlock = false;
            } else {
                continue;
            }
        }

        const renameOrCopy = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
        if (renameOrCopy) {
            const target = unquoteGitPath(renameOrCopy[1] ?? '', false);
            noteTouched(target);
            if (line.includes(' to ') && target && target !== '/dev/null') {
                current = entries.get(target) ?? {
                    path: target,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                };
                entries.set(target, current);
            }
            continue;
        }

        const modeHeader = /^(?:new file mode|deleted file mode|old mode|new mode) (\d{6})$/.exec(
            line,
        );
        if (modeHeader?.[1]) {
            checkMode(modeHeader[1]);
            continue;
        }

        const gitIndexMode = /^index [0-9a-f]+\.\.[0-9a-f]+ (\d{6})$/.exec(line);
        if (gitIndexMode?.[1]) {
            checkMode(gitIndexMode[1]);
            continue;
        }

        const plusHeader = /^\+\+\+ (.+)$/.exec(line);
        if (plusHeader) {
            const filePath = unquoteGitPath(plusHeader[1] ?? '', gitPaths);
            noteTouched(filePath);
            if (filePath !== '/dev/null' && filePath.length > 0) {
                current = entries.get(filePath) ?? {
                    path: filePath,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                };
                entries.set(filePath, current);
            }
            continue;
        }

        const minusHeader = /^--- (.+)$/.exec(line);
        if (minusHeader) {
            const filePath = unquoteGitPath(minusHeader[1] ?? '', gitPaths);
            noteTouched(filePath);
            if (filePath !== '/dev/null' && filePath.length > 0) {
                current = entries.get(filePath) ?? {
                    path: filePath,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                };
                entries.set(filePath, current);
            }
            continue;
        }

        if (line === 'GIT binary patch') {
            binary = true;
            binaryState.inPayload = false;
            binaryState.expectBlock = true;
            if (current) current.binary = true;
            continue;
        }

        if (line.startsWith('Binary files ')) {
            binary = true;
            const binPaths = parseBinaryFilesLine(line, gitPaths);
            if (binPaths) {
                noteTouched(binPaths.oldPath);
                noteTouched(binPaths.newPath);
                const targetPath =
                    binPaths.newPath !== '/dev/null' && binPaths.newPath
                        ? binPaths.newPath
                        : binPaths.oldPath;
                if (targetPath && targetPath !== '/dev/null') {
                    current = entries.get(targetPath) ?? {
                        path: targetPath,
                        additions: 0,
                        deletions: 0,
                        binary: true,
                    };
                    current.binary = true;
                    entries.set(targetPath, current);
                }
            } else if (current) {
                current.binary = true;
            }
            continue;
        }

        if (line.startsWith('Cannot display: file marked as a binary type')) {
            binary = true;
            if (current) current.binary = true;
        }
    }

    const list = [...entries.values()].filter((entry) => entry.path.length > 0);
    const stats: PatchStats = {
        files: list.length,
        additions: list.reduce((total, entry) => total + entry.additions, 0),
        deletions: list.reduce((total, entry) => total + entry.deletions, 0),
        entries: list,
    };
    return { stats, paths: [...touched], unsafeModes: [...unsafeModes], binary };
}

/** 解析 Git / SVN unified diff 用于视图渲染，按 hunk 行数计数防护 `---`/`+++` 代码正文及空上下文行。 */
export function parseUnifiedDiff(text: string): UnifiedDiffFile[] {
    const files: UnifiedDiffFile[] = [];
    let current: UnifiedDiffFile | null = null;
    let oldNo = 0;
    let newNo = 0;
    let oldRemaining = 0;
    let newRemaining = 0;
    let gitPaths = true;
    const binaryState: BinaryBlockState = { inPayload: false, expectBlock: false };
    let inSvnPropertyBlock = false;

    const start = (filePath: string): UnifiedDiffFile => {
        const file: UnifiedDiffFile = { path: filePath, lines: [], binary: false };
        files.push(file);
        return file;
    };

    for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
        if (raw.startsWith('diff --git ')) {
            gitPaths = true;
            resetBinaryBlockState(binaryState);
            inSvnPropertyBlock = false;
            const paths = diffHeaderPaths(raw.slice(11));
            current = start(paths?.newPath ?? unquoteGitPath(raw.slice(11), true));
            oldRemaining = 0;
            newRemaining = 0;
            continue;
        }

        if (consumeBinaryBlockLine(binaryState, raw)) {
            continue;
        }

        const inHunk = oldRemaining > 0 || newRemaining > 0;
        if (inHunk && current) {
            if (raw.startsWith('\\')) {
                current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
                continue;
            }
            if (raw.startsWith('-')) {
                current.lines.push({
                    kind: 'del',
                    oldNo: oldNo++,
                    newNo: null,
                    text: raw.slice(1),
                });
                if (oldRemaining > 0) oldRemaining -= 1;
                continue;
            }
            if (raw.startsWith('+')) {
                current.lines.push({
                    kind: 'add',
                    oldNo: null,
                    newNo: newNo++,
                    text: raw.slice(1),
                });
                if (newRemaining > 0) newRemaining -= 1;
                continue;
            }
            if (raw.startsWith(' ') || (raw === '' && oldRemaining > 0 && newRemaining > 0)) {
                current.lines.push({
                    kind: 'context',
                    oldNo: oldNo++,
                    newNo: newNo++,
                    text: raw.startsWith(' ') ? raw.slice(1) : '',
                });
                if (oldRemaining > 0) oldRemaining -= 1;
                if (newRemaining > 0) newRemaining -= 1;
                continue;
            }
            // 非预期行说明当前 hunk 已提前结束，必须重置计数避免污染后续文件头解析（与 parsePatchMetadata 对齐）。
            oldRemaining = 0;
            newRemaining = 0;
        }
        if (raw.startsWith('Index: ')) {
            gitPaths = false;
            inSvnPropertyBlock = false;
            current = start(unquoteGitPath(raw.slice(7), false));
            oldRemaining = 0;
            newRemaining = 0;
            continue;
        }
        if (raw.startsWith('Property changes on: ')) {
            inSvnPropertyBlock = true;
            continue;
        }
        if (inSvnPropertyBlock) {
            if (raw.startsWith('--- ') || raw.startsWith('+++ ') || raw.startsWith('@@')) {
                inSvnPropertyBlock = false;
            } else {
                continue;
            }
        }
        if (raw.startsWith('--- ')) {
            const target = raw.slice(4);
            if (!current || current.lines.length > 0) {
                current = start(target === '/dev/null' ? '' : unquoteGitPath(target, gitPaths));
            } else if (target !== '/dev/null' && !current.path) {
                current.path = unquoteGitPath(target, gitPaths);
            }
            continue;
        }
        if (raw.startsWith('+++ ')) {
            const target = raw.slice(4);
            if (target !== '/dev/null') {
                const resolved = unquoteGitPath(target, gitPaths);
                if (!current) current = start(resolved);
                else current.path = resolved;
            }
            continue;
        }
        if (raw.startsWith('Binary files ')) {
            const binPaths = parseBinaryFilesLine(raw, gitPaths);
            if (!current && binPaths) {
                const target =
                    binPaths.newPath !== '/dev/null' && binPaths.newPath
                        ? binPaths.newPath
                        : binPaths.oldPath;
                current = start(target);
            }
            if (current) {
                current.binary = true;
                current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
            }
            continue;
        }
        if (!current) continue;
        if (raw === 'GIT binary patch') {
            current.binary = true;
            binaryState.inPayload = false;
            binaryState.expectBlock = true;
            current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
            continue;
        }
        if (raw.startsWith('Cannot display: file marked as a binary type')) {
            current.binary = true;
            current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
            continue;
        }
        if (raw.startsWith('@@')) {
            const hunk = parseHunkHeader(raw);
            if (hunk) {
                oldNo = hunk.oldStart;
                newNo = hunk.newStart;
                oldRemaining = hunk.oldCount;
                newRemaining = hunk.newCount;
            }
            current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
            continue;
        }
        if (raw.startsWith('\\')) {
            current.lines.push({ kind: 'meta', oldNo: null, newNo: null, text: raw });
        }
    }
    return files;
}

/** 构造并排差异行；评论定位仍以原始差异行号和侧别为准。 */
export function buildSplitRows(lines: readonly UnifiedDiffLine[]): UnifiedSplitRow[] {
    const rows: UnifiedSplitRow[] = [];
    const pendingDeletions: UnifiedDiffLine[] = [];
    let deletionCursor = 0;

    const flushDeletions = (): void => {
        for (let index = deletionCursor; index < pendingDeletions.length; index += 1) {
            const line = pendingDeletions[index];
            if (line) rows.push({ kind: 'pair', meta: null, left: line, right: null });
        }
        pendingDeletions.length = 0;
        deletionCursor = 0;
    };

    for (const line of lines) {
        if (line.kind === 'del') {
            pendingDeletions.push(line);
            continue;
        }
        if (line.kind === 'add') {
            const left = pendingDeletions[deletionCursor] ?? null;
            if (left) deletionCursor += 1;
            rows.push({ kind: 'pair', meta: null, left, right: line });
            continue;
        }
        flushDeletions();
        if (line.kind === 'meta') rows.push({ kind: 'meta', meta: line, left: null, right: null });
        else rows.push({ kind: 'pair', meta: null, left: line, right: line });
    }
    flushDeletions();
    return rows;
}

/** 对已偏移的行内评论基于 anchor.snippet / before / after 在当前文件差异中重新定位。 */
export function relocateInlineComments(
    file: UnifiedDiffFile,
    comments: readonly Pick<
        ReviewComment,
        'id' | 'file' | 'line' | 'side' | 'optionId' | 'anchor'
    >[],
    optionId?: string,
): Map<string, RelocatedAnchor> {
    const rowSideOf = (line: UnifiedDiffLine): 'LEFT' | 'RIGHT' =>
        line.kind === 'del' ? 'LEFT' : 'RIGHT';
    const rowNoOf = (line: UnifiedDiffLine): number | null =>
        line.kind === 'del' ? line.oldNo : line.newNo;

    const lineKeys = new Set<string>();
    for (const line of file.lines) {
        if (line.kind === 'meta') continue;
        const no = rowNoOf(line);
        if (no !== null) lineKeys.add(`${rowSideOf(line)}:${String(no)}`);
        if (line.kind === 'context' && line.oldNo !== null)
            lineKeys.add(`LEFT:${String(line.oldNo)}`);
    }

    const relocated = new Map<string, RelocatedAnchor>();
    for (const comment of comments) {
        if (comment.file !== file.path || !comment.anchor?.snippet) continue;
        if (optionId && comment.optionId && comment.optionId !== optionId) continue;
        const key = `${comment.side ?? 'RIGHT'}:${String(comment.line)}`;
        if (lineKeys.has(key)) continue;

        const sameSideNeighbor = (
            idx: number,
            step: -1 | 1,
            side: 'LEFT' | 'RIGHT',
        ): UnifiedDiffLine | undefined => {
            for (
                let cursor = idx + step;
                cursor >= 0 && cursor < file.lines.length;
                cursor += step
            ) {
                const probe = file.lines[cursor];
                if (!probe || probe.kind === 'meta') break;
                if (side === 'LEFT' ? probe.oldNo !== null : probe.newNo !== null) return probe;
            }
            return undefined;
        };

        let bestIndex = -1;
        let bestScore = -1;
        for (let idx = 0; idx < file.lines.length; idx += 1) {
            const candidate = file.lines[idx];
            if (
                !candidate ||
                candidate.kind === 'meta' ||
                candidate.text !== comment.anchor.snippet
            )
                continue;
            const targetSide =
                comment.side === 'LEFT' && candidate.oldNo !== null ? 'LEFT' : rowSideOf(candidate);
            let score = 1;
            if (
                comment.anchor.before !== undefined &&
                ((idx > 0 && file.lines[idx - 1]?.text === comment.anchor.before) ||
                    sameSideNeighbor(idx, -1, targetSide)?.text === comment.anchor.before)
            )
                score += 2;
            if (
                comment.anchor.after !== undefined &&
                ((idx + 1 < file.lines.length &&
                    file.lines[idx + 1]?.text === comment.anchor.after) ||
                    sameSideNeighbor(idx, 1, targetSide)?.text === comment.anchor.after)
            )
                score += 2;
            if (score > bestScore) {
                bestScore = score;
                bestIndex = idx;
            }
        }
        const target = bestIndex >= 0 ? file.lines[bestIndex] : undefined;
        if (target) {
            const side =
                comment.side === 'LEFT' && target.oldNo !== null ? 'LEFT' : rowSideOf(target);
            const lineNo = side === 'LEFT' ? target.oldNo : target.newNo;
            if (lineNo !== null) relocated.set(comment.id, { side, line: lineNo });
        }
    }
    return relocated;
}
