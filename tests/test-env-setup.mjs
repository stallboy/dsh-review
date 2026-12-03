/**
 * 测试进程级隔离预加载钩子（通过 node --import ./tests/test-env-setup.mjs 注入）：
 * 1. 全局禁用 Git core.fsmonitor 并跳过系统级 gitconfig 与终端交互，防止 Windows 临时仓库泄漏常驻 8 线程 fsmonitor--daemon 进程；
 * 2. 在 Windows 上将 Git\mingw64\bin 与 Git\usr\bin 置于 PATH 最前，跳过 Git\cmd\git.exe 转发壳，
 *    将每次 git 调用的 Windows OS 进程创建数减半（大幅降低 PcaSvc/兼容服务分析负载并提速约 2.5 倍）；
 * 3. 在 DSH_TEST_RUN_ROOT 下为每个测试 worker 进程分配独立的 DSH_HOME 与 TMPDIR/TEMP/TMP，
 *    彻底阻断跨测试进程争用 ~/.dsh/dsh-code-review/*、recovery 文件及系统 %TEMP% 累积残留。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

function disableGitFsmonitor() {
    const existingCount = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10);
    const count = Number.isInteger(existingCount) && existingCount > 0 ? existingCount : 0;
    for (let i = 0; i < count; i += 1) {
        if ((process.env[`GIT_CONFIG_KEY_${i}`] ?? '').toLowerCase() === 'core.fsmonitor') {
            process.env[`GIT_CONFIG_VALUE_${i}`] = 'false';
            return;
        }
    }
    process.env.GIT_CONFIG_COUNT = String(count + 1);
    process.env[`GIT_CONFIG_KEY_${count}`] = 'core.fsmonitor';
    process.env[`GIT_CONFIG_VALUE_${count}`] = 'false';
}

/** Windows 下若 PATH 中命中 Git\cmd\git.exe 转发壳且存在同级 mingw64\bin\git.exe，优先直调真实二进制。 */
function preferDirectWindowsGitBinary() {
    if (process.platform !== 'win32') return;
    const rawPath = process.env.PATH ?? '';
    const entries = rawPath.split(path.delimiter).filter(Boolean);
    const lowerEntries = new Set(
        entries.map((entry) => entry.replace(/[\\/]+$/, '').toLowerCase()),
    );
    for (const entry of entries) {
        const normalized = entry.replace(/[\\/]+$/, '');
        if (!/[\\/]cmd$/i.test(normalized)) continue;
        if (!existsSync(path.join(normalized, 'git.exe'))) continue;
        const gitRoot = path.dirname(normalized);
        const mingwBin = path.join(gitRoot, 'mingw64', 'bin');
        if (!existsSync(path.join(mingwBin, 'git.exe'))) continue;
        const prepend = [];
        if (!lowerEntries.has(mingwBin.toLowerCase())) prepend.push(mingwBin);
        const usrBin = path.join(gitRoot, 'usr', 'bin');
        if (existsSync(path.join(usrBin, 'sh.exe')) && !lowerEntries.has(usrBin.toLowerCase())) {
            prepend.push(usrBin);
        }
        if (prepend.length > 0) {
            process.env.PATH = [...prepend, rawPath].join(path.delimiter);
        }
        return;
    }
}

disableGitFsmonitor();
preferDirectWindowsGitBinary();
if (process.env.GIT_CONFIG_NOSYSTEM === undefined) process.env.GIT_CONFIG_NOSYSTEM = '1';
if (process.env.GIT_TERMINAL_PROMPT === undefined) process.env.GIT_TERMINAL_PROMPT = '0';

const runRoot = process.env.DSH_TEST_RUN_ROOT?.trim();
if (runRoot && process.env.DSH_TEST_WORKER_PID !== String(process.pid)) {
    const workerId = `w-${process.pid}-${randomBytes(4).toString('hex')}`;
    const workerRoot = path.join(runRoot, workerId);
    const dshHome = path.join(workerRoot, 'dsh-home');
    const tmpDir = path.join(workerRoot, 'tmp');
    mkdirSync(dshHome, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });

    process.env.DSH_TEST_WORKER_PID = String(process.pid);
    process.env.DSH_HOME = dshHome;
    process.env.TMPDIR = tmpDir;
    process.env.TEMP = tmpDir;
    process.env.TMP = tmpDir;
}
