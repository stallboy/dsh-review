/**
 * 受控隔离文件读写代理（I12）：
 * - 通过同目录独立子进程 `audit-files-worker.js` 逐级 `chdir` + `lstat`/`fstat` dev/ino 校验防符号链接与目录重定向；
 * - 新增 `readBatch` 减少批量读取时的子进程 spawn 开销。
 */

import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ExpectedCommitEntry } from '../vcs/types.js';

export interface StagePublishFile {
    path: string;
    content: string;
    /** 提供时以受控句柄校验当前内容完全一致后覆盖；省略时独占新建并拒绝既有文件或符号链接。 */
    expectedText?: string;
}

export interface StageWrittenFile {
    path: string;
    expectedHash: string;
    previousText?: string;
}

/** 发布失败后的受控回滚无法确认现场清理干净时抛出，调用方必须转入 AuditStopUnknown 保留现场。 */
export class AuditFilesRollbackError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AuditFilesRollbackError';
    }
}

export interface AuditFilesRequest {
    op:
        | 'read'
        | 'readBatch'
        | 'list'
        | 'write'
        | 'snapshot'
        | 'remove'
        | 'mkdir'
        | 'cleanAuditRoot'
        | 'publishStage'
        | 'rollbackStage'
        | 'assertStage';
    paths: string[];
    text?: string;
    expectedText?: string | null;
    createOnly?: boolean;
    createExclusive?: boolean;
    entries?: ExpectedCommitEntry[];
    removeEmptyParent?: boolean;
    stagePublish?: {
        files: StagePublishFile[];
        evidenceDirs: string[];
        existingPatches: string[];
    };
    stageRollback?: {
        writtenFiles: StageWrittenFile[];
        createdDirs: string[];
    };
    stageAssert?: {
        manifest: Record<string, string>;
    };
    timeoutMs?: number;
}

export interface AuditFilesResult {
    bytes?: Buffer | null;
    files?: Record<string, Buffer | null>;
    names?: string[];
    entries?: ExpectedCommitEntry[];
    missing?: string[];
    directory?: string;
    manifest?: Record<string, string>;
    writtenFiles?: StageWrittenFile[];
    createdDirs?: string[];
    removedFiles?: string[];
}

export async function auditFiles(
    root: string,
    request: AuditFilesRequest,
): Promise<AuditFilesResult> {
    const cwd = await realpath(root);
    const requiresRollbackSafety = request.op === 'publishStage' || request.op === 'rollbackStage';
    const failUnverified = (message: string): Error =>
        requiresRollbackSafety ? new AuditFilesRollbackError(message) : new Error(message);
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [fileURLToPath(new URL('./audit-files-worker.js', import.meta.url))],
            {
                cwd,
                windowsHide: true,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
                serialization: 'advanced',
            },
        );
        let timedOut = false;
        let settled = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, request.timeoutMs ?? 30_000);
        timer.unref();
        const settleResolve = (value: AuditFilesResult): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const settleReject = (error: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        };
        child.once(
            'message',
            (message: { result?: AuditFilesResult; error?: string; rollbackFailed?: boolean }) => {
                if (timedOut) return;
                if (message.result) settleResolve(message.result);
                else if (message.rollbackFailed) {
                    settleReject(
                        new AuditFilesRollbackError(
                            message.error ?? '评审产物发布失败且无法确认清理',
                        ),
                    );
                } else {
                    settleReject(new Error(message.error ?? '评审文件操作未返回结果'));
                }
            },
        );
        child.once('error', (error) => {
            settleReject(failUnverified(error.message));
        });
        child.once('close', () => {
            settleReject(
                failUnverified(timedOut ? '核验或写入评审产物超时' : '评审文件操作未完成'),
            );
        });
        child.send({ ...request, root: cwd }, (error) => {
            if (error) {
                if (!child.killed) child.kill('SIGKILL');
                settleReject(failUnverified(error.message));
            }
        });
    });
}
