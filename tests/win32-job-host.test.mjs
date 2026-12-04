import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { debugLog, debugLogFilePath } from '../packages/dsh-plugin/dist/host/runtime/debug-log.js';
import { runProcess, runProcessBuffer } from '../packages/dsh-plugin/dist/host/runtime/shell.js';
import {
    WIN32_CREATE_NO_WINDOW,
    withNoWindowCreateProcess,
} from '../packages/dsh-plugin/dist/host/runtime/win32-job-host.js';

test('withNoWindowCreateProcess 强制附加 CREATE_NO_WINDOW (0x08000000) 且透传其余参数', () => {
    let capturedFlags = 0;
    let capturedArgs = null;
    const rawApi = {
        createProcessW(
            applicationName,
            commandLine,
            processAttributes,
            threadAttributes,
            inheritHandles,
            creationFlags,
            environment,
            currentDirectory,
            startupInfo,
            processInfo,
        ) {
            capturedFlags = creationFlags;
            capturedArgs = [
                applicationName,
                commandLine,
                processAttributes,
                threadAttributes,
                inheritHandles,
                environment,
                currentDirectory,
                startupInfo,
                processInfo,
            ];
            return 1;
        },
        closeHandle: () => 1,
    };

    const wrapped = withNoWindowCreateProcess(rawApi);
    const result = wrapped.createProcessW(
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'git rev-parse --show-toplevel',
        null,
        null,
        1,
        1028, // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
        null,
        'C:\\repo',
        1n,
        2n,
    );

    assert.equal(result, 1);
    assert.equal(WIN32_CREATE_NO_WINDOW, 0x08000000);
    assert.equal(capturedFlags, (1028 | 0x08000000) >>> 0);
    assert.deepEqual(capturedArgs, [
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'git rev-parse --show-toplevel',
        null,
        null,
        1,
        null,
        'C:\\repo',
        1n,
        2n,
    ]);
    assert.equal(wrapped.closeHandle, rawApi.closeHandle);
});

test('killTreeOnExit 子进程在当前平台正常执行并回传 stdout', async () => {
    const textResult = await runProcess(
        process.execPath,
        ['-e', 'process.stdout.write("ok-job")'],
        {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            killTreeOnExit: true,
        },
    );
    assert.equal(textResult.code, 0, JSON.stringify(textResult));
    assert.equal(textResult.stdout, 'ok-job');
    assert.equal(textResult.processTreeStopped, true);

    const bufResult = await runProcessBuffer(
        process.execPath,
        ['-e', 'process.stdout.write(Buffer.from([1, 2, 3]))'],
        {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            killTreeOnExit: true,
        },
    );
    assert.equal(bufResult.code, 0, JSON.stringify(bufResult));
    assert.deepEqual([...bufResult.stdout], [1, 2, 3]);
    assert.equal(bufResult.processTreeStopped, true);

    const fastText = await runProcess(
        process.execPath,
        ['-e', 'process.stdout.write("ok-fast-leaf")'],
        {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            killTreeOnExit: true,
            fastLeafProcess: true,
        },
    );
    assert.equal(fastText.code, 0, JSON.stringify(fastText));
    assert.equal(fastText.stdout, 'ok-fast-leaf');
    assert.equal(fastText.processTreeStopped, true);

    const fastBuf = await runProcessBuffer(
        process.execPath,
        ['-e', 'process.stdout.write(Buffer.from([4, 5, 6]))'],
        {
            cwd: process.cwd(),
            timeoutMs: 10_000,
            killTreeOnExit: true,
            fastLeafProcess: true,
        },
    );
    assert.equal(fastBuf.code, 0, JSON.stringify(fastBuf));
    assert.deepEqual([...fastBuf.stdout], [4, 5, 6]);
    assert.equal(fastBuf.processTreeStopped, true);
});

test('debugLog 落盘到 plugin-debug.log 并自动脱敏 Bearer 与敏感字段', async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dcr-debug-log-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    debugLog(
        'test',
        'authorization Bearer super-secret-tok failed',
        { token: 'tok-123', password: 'pw-456', phase: 'ready' },
        dir,
    );
    const content = await readFile(debugLogFilePath(dir), 'utf8');
    assert.match(content, /\[test\]/);
    assert.match(content, /Bearer \[REDACTED\]/);
    assert.match(content, /"token":"\[REDACTED\]"/);
    assert.match(content, /"password":"\[REDACTED\]"/);
    assert.match(content, /"phase":"ready"/);
    assert.equal(content.includes('super-secret-tok'), false);
    assert.equal(content.includes('tok-123'), false);
    assert.equal(content.includes('pw-456'), false);
});
