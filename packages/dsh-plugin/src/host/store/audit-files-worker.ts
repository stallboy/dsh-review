/**
 * 受控文件操作独立子进程工作器（I12）：
 * - 全部写/删/目录创建分支强制 `assertAiReviewPath` 校验；
 * - 新增 `readBatch` 批量安全读取；
 * - 统一 `safeUnlinkVerifiedFile` 消除重复隔离重命名回滚块，保护临时文件清理异常并守卫 `removeEmptyParent`。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    statSync,
    unlinkSync,
    writeFileSync,
    type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { ExpectedCommitEntry } from '../vcs/types.js';
import type { AuditFilesRequest, AuditFilesResult, StageWrittenFile } from './audit-files.js';

const rootIdentity = statSync('.', { bigint: true });

class WorkerRollbackError extends Error {
    readonly rollbackFailed = true;
    constructor(message: string) {
        super(message);
        this.name = 'WorkerRollbackError';
    }
}

function inspect(file: string) {
    try {
        return lstatSync(file, { bigint: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

function redirected(file: string): never {
    throw new Error(`评审产物禁止路径重定向：${file}`);
}

function parts(file: string): string[] {
    const components = file.split('/');
    if (
        components.some(
            (part) => !part || part === '.' || part === '..' || /[\\:\r\n\0]/.test(part),
        )
    ) {
        redirected(file);
    }
    return components;
}

function assertAiReviewPath(file: string): string[] {
    const components = parts(file);
    if (components[0] !== '.ai-review' || components.length < 2) redirected(file);
    return components;
}

function assertDirectory(expected: string): void {
    if (path.relative(expected, realpathSync('.')) !== '') redirected(expected);
}

function enter(
    root: string,
    components: string[],
    create = false,
    createOnly = false,
    createdDirs?: string[],
): string {
    process.chdir(root);
    assertDirectory(root);
    const currentRoot = statSync('.', { bigint: true });
    if (currentRoot.dev !== rootIdentity.dev || currentRoot.ino !== rootIdentity.ino) {
        redirected(root);
    }
    let directory = root;
    let relPath = '';
    for (const [index, part] of components.entries()) {
        relPath = relPath ? `${relPath}/${part}` : part;
        if (create) {
            try {
                mkdirSync(part);
                createdDirs?.push(relPath);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                if (createOnly && index === components.length - 1) {
                    throw new Error(`审查目录已存在：${part}`);
                }
            }
        }
        const expected = lstatSync(part, { bigint: true });
        if (!expected.isDirectory() || expected.isSymbolicLink()) redirected(part);
        process.chdir(part);
        directory = path.join(directory, part);
        assertDirectory(directory);
        const actual = statSync('.', { bigint: true });
        if (expected.dev !== actual.dev || expected.ino !== actual.ino) redirected(part);
    }
    return directory;
}

function readLeaf(file: string, directory: string): Buffer | null {
    const info = inspect(file);
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) redirected(file);
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (
            !opened.isFile() ||
            opened.dev !== info.dev ||
            opened.ino !== info.ino ||
            opened.nlink !== 1n
        ) {
            redirected(file);
        }
        const bytes = readFileSync(fd);
        assertDirectory(directory);
        return bytes;
    } finally {
        closeSync(fd);
    }
}

function writeLeaf(
    file: string,
    directory: string,
    content: string | Buffer,
    createExclusive = false,
): void {
    const info = inspect(file);
    if (createExclusive) {
        if (info) {
            if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) redirected(file);
            throw Object.assign(new Error(`评审产物已存在：${file}`), { code: 'EEXIST' });
        }
        const fd = openSync(
            file,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        );
        let created: BigIntStats | undefined;
        let closed = false;
        try {
            created = fstatSync(fd, { bigint: true });
            if (!created.isFile() || created.nlink !== 1n) redirected(file);
            writeFileSync(fd, content);
            const afterWrite = fstatSync(fd, { bigint: true });
            if (
                !afterWrite.isFile() ||
                afterWrite.dev !== created.dev ||
                afterWrite.ino !== created.ino ||
                afterWrite.nlink !== 1n
            ) {
                redirected(file);
            }
            closeSync(fd);
            closed = true;
            const written = inspect(file);
            if (
                !written?.isFile() ||
                written.isSymbolicLink() ||
                written.dev !== created.dev ||
                written.ino !== created.ino ||
                written.nlink !== 1n
            ) {
                redirected(file);
            }
            assertDirectory(directory);
        } catch (error) {
            if (!closed) {
                try {
                    closeSync(fd);
                } catch {
                    // 忽略关闭失败以保留原始错误
                }
            }
            if (created) {
                const leftover = inspect(file);
                if (
                    leftover?.isFile() &&
                    !leftover.isSymbolicLink() &&
                    leftover.dev === created.dev &&
                    leftover.ino === created.ino &&
                    leftover.nlink === 1n
                ) {
                    try {
                        unlinkSync(file);
                    } catch {
                        // 忽略残留清理失败以保留原始错误
                    }
                }
            }
            throw error;
        }
        return;
    }
    if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n)) redirected(file);
    const temp = `.audit-${randomUUID()}.tmp`;
    const fd = openSync(temp, 'wx');
    try {
        let created: BigIntStats;
        try {
            writeFileSync(fd, content);
            created = fstatSync(fd, { bigint: true });
        } finally {
            closeSync(fd);
        }
        assertDirectory(directory);
        renameSync(temp, file);
        const written = inspect(file);
        if (
            !written?.isFile() ||
            written.isSymbolicLink() ||
            written.dev !== created.dev ||
            written.ino !== created.ino ||
            written.nlink !== 1n
        ) {
            redirected(file);
        }
        assertDirectory(directory);
    } catch (error) {
        try {
            if (inspect(temp)) unlinkSync(temp);
        } catch {
            // 保护原始错误不被临时文件清理异常吞没
        }
        throw error;
    }
}

function blobHash(bytes: Buffer): string {
    return createHash('sha1')
        .update(`blob ${String(bytes.length)}\0`)
        .update(bytes)
        .digest('hex');
}

/** 隔离重命名 → 核验内容哈希 → 删除；若核验失败则尝试硬链接恢复原文件名。 */
function safeUnlinkVerifiedFile(
    leaf: string,
    directory: string,
    expectedHash: string,
    mismatchMessage: string,
): void {
    const isolated = `.audit-recovery-${randomUUID()}.tmp`;
    renameSync(leaf, isolated);
    try {
        const bytes = readLeaf(isolated, directory);
        if (!bytes || blobHash(bytes) !== expectedHash) {
            throw new Error(mismatchMessage);
        }
    } catch (verifyError) {
        try {
            linkSync(isolated, leaf);
            unlinkSync(isolated);
        } catch {
            throw new Error(`本轮产物无法安全复原，已保存在 ${path.join(directory, isolated)}`);
        }
        throw verifyError;
    }
    unlinkSync(isolated);
    assertDirectory(directory);
}

function snapshot(
    root: string,
    paths: string[],
): Required<Pick<AuditFilesResult, 'entries' | 'missing'>> {
    const entries = new Map<string, ExpectedCommitEntry>();
    const missing: string[] = [];
    const visit = (file: string): void => {
        try {
            const components = parts(file);
            const leaf = components.pop();
            if (!leaf) redirected(file);
            const directory = enter(root, components);
            const info = inspect(leaf);
            if (info?.isDirectory() && !info.isSymbolicLink()) {
                const folder = enter(root, [...components, leaf]);
                const names = readdirSync('.').sort();
                assertDirectory(folder);
                for (const name of names) visit(`${file}/${name}`);
                return;
            }
            const bytes = readLeaf(leaf, directory);
            if (bytes === null) {
                missing.push(file);
                return;
            }
            entries.set(file, {
                path: file,
                blobHash: blobHash(bytes),
                mode: info && (info.mode & 0o111n) !== 0n ? '100755' : '100644',
            });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            missing.push(file);
        }
    };
    for (const file of paths) visit(file);
    return { entries: [...entries.values()], missing };
}

function rollbackStageFiles(
    root: string,
    writtenFiles: StageWrittenFile[],
    createdDirs: string[],
): string[] {
    const failures: string[] = [];
    for (const item of [...writtenFiles].reverse()) {
        try {
            const components = assertAiReviewPath(item.path);
            const leaf = components.pop();
            if (!leaf) redirected(item.path);
            const directory = enter(root, components);
            if (item.previousText !== undefined) {
                const current = readLeaf(leaf, directory);
                if (!current || blobHash(current) !== item.expectedHash) {
                    throw new Error(`清理前问题记录再次变化：${item.path}`);
                }
                writeLeaf(leaf, directory, Buffer.from(item.previousText, 'utf8'), false);
            } else {
                const info = inspect(leaf);
                if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) {
                    throw new Error(`清理前新建产物异常：${item.path}`);
                }
                safeUnlinkVerifiedFile(
                    leaf,
                    directory,
                    item.expectedHash,
                    `清理前新建产物已变化：${item.path}`,
                );
            }
        } catch (error) {
            failures.push(error instanceof Error ? error.message : String(error));
        }
    }
    for (const dirRel of [...createdDirs].reverse()) {
        try {
            const components = assertAiReviewPath(dirRel);
            const leaf = components.pop();
            if (!leaf) continue;
            enter(root, components);
            const info = inspect(leaf);
            if (info?.isDirectory() && !info.isSymbolicLink()) rmdirSync(leaf);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
                failures.push(error instanceof Error ? error.message : String(error));
            }
        }
    }
    releaseWorkingDirectory(root);
    return failures;
}

function publishStage(
    root: string,
    payload: NonNullable<AuditFilesRequest['stagePublish']>,
): AuditFilesResult {
    const writtenFiles: StageWrittenFile[] = [];
    const createdDirs: string[] = [];
    const manifest: Record<string, string> = {};
    try {
        for (const file of payload.files) {
            const components = assertAiReviewPath(file.path);
            const leaf = components.pop();
            if (!leaf) redirected(file.path);
            const directory = enter(root, components, true, false, createdDirs);
            const contentBytes = Buffer.from(file.content, 'utf8');
            const expectedHash = blobHash(contentBytes);
            if (file.expectedText !== undefined) {
                const current = readLeaf(leaf, directory);
                if (current === null || current.toString('utf8') !== file.expectedText) {
                    throw new Error('问题记录已变化，不能覆盖发布');
                }
                writeLeaf(leaf, directory, contentBytes, false);
                writtenFiles.push({
                    path: file.path,
                    expectedHash,
                    previousText: file.expectedText,
                });
            } else {
                writeLeaf(leaf, directory, contentBytes, true);
                writtenFiles.push({ path: file.path, expectedHash });
            }
            manifest[file.path] = expectedHash;
        }

        const walkEvidence = (currentRel: string, currentComponents: string[]): void => {
            const folder = enter(root, currentComponents);
            const names = readdirSync('.').sort();
            assertDirectory(folder);
            for (const name of names) {
                enter(root, currentComponents);
                const info = inspect(name);
                if (!info) throw new Error(`审查证据在收集过程中消失：${currentRel}/${name}`);
                if (info.isSymbolicLink()) throw new Error('审查证据不允许符号链接');
                if (info.isDirectory()) {
                    walkEvidence(`${currentRel}/${name}`, [...currentComponents, name]);
                } else if (info.isFile()) {
                    const bytes = readLeaf(name, folder);
                    if (bytes === null) throw new Error(`审查证据无法读取：${currentRel}/${name}`);
                    manifest[`${currentRel}/${name}`] = blobHash(bytes);
                } else {
                    throw new Error('审查证据不是普通文件');
                }
            }
        };

        for (const evidenceDir of payload.evidenceDirs) {
            const components = assertAiReviewPath(evidenceDir);
            const leaf = components.pop();
            if (!leaf) redirected(evidenceDir);
            try {
                enter(root, components);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            const info = inspect(leaf);
            if (!info) continue;
            if (info.isSymbolicLink()) throw new Error('审查证据不允许符号链接');
            if (!info.isDirectory()) throw new Error('审查证据目录不可用');
            walkEvidence(evidenceDir, [...components, leaf]);
        }

        for (const patchPath of payload.existingPatches) {
            const components = assertAiReviewPath(patchPath);
            const leaf = components.pop();
            if (!leaf) redirected(patchPath);
            const directory = enter(root, components);
            const bytes = readLeaf(leaf, directory);
            if (bytes === null) throw new Error(`历史补丁文件缺失：${patchPath}`);
            manifest[patchPath] = blobHash(bytes);
        }

        assertStage(root, manifest);
        process.chdir(root);
        return { manifest, writtenFiles, createdDirs };
    } catch (error) {
        const failures = rollbackStageFiles(root, writtenFiles, createdDirs);
        if (failures.length > 0) {
            throw new WorkerRollbackError(`评审产物发布失败且无法确认清理：${failures.join('；')}`);
        }
        throw error;
    }
}

function cleanAuditRoot(root: string, relative: string): AuditFilesResult {
    const components = assertAiReviewPath(relative);
    if (components.length !== 3 || components[1] !== 'audits') redirected(relative);
    let folder: string;
    try {
        folder = enter(root, components);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            process.chdir(root);
            return { removedFiles: [] };
        }
        throw error;
    }
    const names = readdirSync('.').sort();
    assertDirectory(folder);
    const removedFiles: string[] = [];
    for (const name of names) {
        const info = inspect(name);
        if (!info) continue;
        if (info.isSymbolicLink()) redirected(`${relative}/${name}`);
        if (info.isDirectory()) continue;
        if (info.isFile()) {
            if (info.nlink !== 1n) redirected(`${relative}/${name}`);
            unlinkSync(name);
            removedFiles.push(name);
        } else {
            redirected(`${relative}/${name}`);
        }
    }
    assertDirectory(folder);
    process.chdir(root);
    return { removedFiles };
}

function assertStage(root: string, manifest: Record<string, string>): AuditFilesResult {
    const byParent = new Map<string, string[]>();
    for (const relative of Object.keys(manifest)) {
        assertAiReviewPath(relative);
        const parent = path.posix.dirname(relative);
        const name = path.posix.basename(relative);
        const list = byParent.get(parent) ?? [];
        list.push(name);
        byParent.set(parent, list);
    }
    for (const [parent, expectedNames] of byParent) {
        const parentComponents = assertAiReviewPath(parent);
        const folder = enter(root, parentComponents);
        const names = readdirSync('.').sort();
        assertDirectory(folder);
        const actualFiles: string[] = [];
        for (const name of names) {
            const info = inspect(name);
            if (!info || info.isSymbolicLink()) redirected(`${parent}/${name}`);
            if (info.isDirectory()) continue;
            if (info.isFile()) {
                if (info.nlink !== 1n) redirected(`${parent}/${name}`);
                actualFiles.push(name);
            } else {
                redirected(`${parent}/${name}`);
            }
        }
        actualFiles.sort();
        const expectedSorted = [...expectedNames].sort();
        const expectedSet = new Set(expectedSorted);
        const actualSet = new Set(actualFiles);
        const extra = actualFiles.filter((name) => !expectedSet.has(name));
        const missing = expectedSorted.filter((name) => !actualSet.has(name));
        if (extra.length > 0) {
            throw new Error(`本轮产物目录包含清单外文件：${parent}（${extra.join(', ')}）`);
        }
        if (missing.length > 0) {
            throw new Error(`本轮产物目录缺少清单文件：${parent}（${missing.join(', ')}）`);
        }
    }
    for (const [relative, expectedHash] of Object.entries(manifest)) {
        const components = assertAiReviewPath(relative);
        const leaf = components.pop();
        if (!leaf) redirected(relative);
        const directory = enter(root, components);
        const bytes = readLeaf(leaf, directory);
        if (bytes === null || blobHash(bytes) !== expectedHash) {
            throw new Error(`已发布的审查产物发生变化：${relative}`);
        }
    }
    process.chdir(root);
    return {};
}

function readBatch(root: string, filePaths: string[]): AuditFilesResult {
    const files: Record<string, Buffer | null> = {};
    for (const rel of filePaths) {
        try {
            const components = parts(rel);
            const leaf = components.pop();
            if (!leaf) redirected(rel);
            const directory = enter(root, components);
            files[rel] = readLeaf(leaf, directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                files[rel] = null;
            } else {
                throw error;
            }
        }
    }
    return { files };
}

function run(request: AuditFilesRequest & { root: string }): AuditFilesResult {
    const { root, paths } = request;
    if (request.op === 'snapshot') return snapshot(root, paths);
    if (request.op === 'readBatch') return readBatch(root, paths);
    if (request.op === 'mkdir') {
        const target = paths[0];
        if (!target) throw new Error('缺少目录路径');
        const components = assertAiReviewPath(target);
        const directory = enter(root, components, true, false);
        process.chdir(root);
        return { directory };
    }
    if (request.op === 'cleanAuditRoot') {
        const target = paths[0];
        if (!target) throw new Error('缺少审查目录路径');
        return cleanAuditRoot(root, target);
    }
    if (request.op === 'publishStage') {
        if (!request.stagePublish) throw new Error('缺少阶段发布参数');
        return publishStage(root, request.stagePublish);
    }
    if (request.op === 'rollbackStage') {
        if (!request.stageRollback) throw new Error('缺少阶段回滚参数');
        const failures = rollbackStageFiles(
            root,
            request.stageRollback.writtenFiles,
            request.stageRollback.createdDirs,
        );
        if (failures.length > 0) {
            throw new WorkerRollbackError(`评审产物发布失败且无法确认清理：${failures.join('；')}`);
        }
        return {};
    }
    if (request.op === 'assertStage') {
        if (!request.stageAssert) throw new Error('缺少阶段核验参数');
        return assertStage(root, request.stageAssert.manifest);
    }
    if (request.op === 'remove') {
        for (const p of paths) assertAiReviewPath(p);
        const before = snapshot(root, paths);
        if (JSON.stringify(before.entries) !== JSON.stringify(request.entries)) {
            throw new Error('本轮产物已变化');
        }
        for (const entry of before.entries) {
            const components = assertAiReviewPath(entry.path);
            const leaf = components.pop();
            if (!leaf) redirected(entry.path);
            const directory = enter(root, components);
            safeUnlinkVerifiedFile(
                leaf,
                directory,
                entry.blobHash,
                `本轮产物已变化：${entry.path}`,
            );
            // 仅当存在嵌套子目录（长度 > 1，绝不尝试删除 `.ai-review` 根）时尝试清理空父目录。
            if (request.removeEmptyParent && components.length > 1) {
                const parent = components.pop();
                if (parent) {
                    enter(root, components);
                    try {
                        rmdirSync(parent);
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
                    }
                }
            }
        }
        return {};
    }
    const target = paths[0];
    if (!target) throw new Error('缺少目标文件路径');
    const components = request.op === 'write' ? assertAiReviewPath(target) : parts(target);
    try {
        if (request.op === 'list') {
            const folder = enter(root, components);
            const names = readdirSync('.', { withFileTypes: true })
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name);
            assertDirectory(folder);
            return { names };
        }
        const leaf = components.pop();
        if (!leaf) redirected(target);
        const directory = enter(root, components, request.op === 'write', request.createOnly);
        if (request.op === 'read') return { bytes: readLeaf(leaf, directory) };
        if (
            request.expectedText !== undefined &&
            (readLeaf(leaf, directory)?.toString('utf8') ?? null) !== request.expectedText
        ) {
            throw new Error('评审产物在写入前已更新');
        }
        writeLeaf(leaf, directory, request.text ?? '', request.createExclusive === true);
        return {};
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || request.op === 'write') {
            throw error;
        }
        return request.op === 'list' ? { names: [] } : { bytes: null };
    }
}

function releaseWorkingDirectory(root: string): void {
    try {
        process.chdir(root);
    } catch {
        // 退出前尽力归还工作目录句柄（Windows 下避免锁定目录）
    }
}

process.once('message', (request: AuditFilesRequest & { root: string }) => {
    try {
        const result = run(request);
        releaseWorkingDirectory(request.root);
        process.send?.({ result });
    } catch (error) {
        releaseWorkingDirectory(request.root);
        process.send?.({
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof WorkerRollbackError ? { rollbackFailed: true } : {}),
        });
    } finally {
        process.disconnect?.();
    }
});
