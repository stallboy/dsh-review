/**
 * 测试进程级隔离预加载钩子（通过 node --import ./tests/test-env-setup.mjs 注入）：
 * 1. 全局禁用 Git core.fsmonitor，防止 Windows 临时仓库泄漏常驻 8 线程 fsmonitor--daemon 进程；
 * 2. 在 DSH_TEST_RUN_ROOT 下为每个测试 worker 进程分配独立的 DSH_HOME 与 TMPDIR/TEMP/TMP，
 *    彻底阻断跨测试进程争用 ~/.dsh/dsh-code-review/*、recovery 文件及系统 %TEMP% 累积残留。
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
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

disableGitFsmonitor();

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
