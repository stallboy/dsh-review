import {
  loadWin32ProcessBindings,
  spawnCurrentTokenJobProcess,
  pollProcessExit,
  isJobEmpty,
  terminateJob,
  closeHandleChecked,
  type SpawnedJobProcess,
} from '@deepseek-ai/dsh-win32-process';
import { resolveWindowsExecutable } from './shell.js';

interface Win32JobRunnerInput {
  command: string;
  args: string[];
  cwd: string;
  stripElectronRunAsNode?: boolean;
}

const POLL_BACKOFF_MS = [2, 5, 10, 25] as const;

const input = JSON.parse(process.argv[2] ?? '{}') as Win32JobRunnerInput;
const api = loadWin32ProcessBindings();
let child: SpawnedJobProcess | undefined;
let stopping = false;
const stop = (): void => {
  stopping = true;
  if (child) {
    try { terminateJob(api, child.job, 143); } catch {}
  }
};
process.on('message', stop);
process.on('disconnect', stop);
const report = (value: object) => new Promise<void>((resolve, reject) => {
  if (!process.send) { reject(new Error('Windows Job 缺少私有 IPC')); return; }
  process.send(value, (error) => (error ? reject(error) : resolve()));
});
const waitPoll = (attempt: number) => new Promise<void>((resolve) =>
  setTimeout(resolve, POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)]!));
try {
  const executable = resolveWindowsExecutable(input.command, input.cwd);
  if (!executable) throw new Error('无法找到进程执行文件：' + input.command);
  const isBatch = /\.(?:cmd|bat)$/i.test(executable);
  let spawnApp = executable;
  let spawnCmd = input.command;
  let spawnArgs = input.args;
  if (isBatch) {
    const comspec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'C:\\Windows\\System32\\cmd.exe';
    spawnApp = comspec;
    spawnCmd = comspec;
    // 通过 cmd.exe /d /c call 包装 .cmd/.bat，避免 CreateProcessW 触发 ERROR_BAD_EXE_FORMAT 且保留引号边界。
    spawnArgs = ['/d', '/c', 'call', executable, ...input.args];
  }
  const excludedEnvKeys = input.stripElectronRunAsNode
    ? new Set(['NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'ELECTRON_RUN_AS_NODE'])
    : new Set(['NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE']);
  child = spawnCurrentTokenJobProcess(api, {
    applicationName: spawnApp,
    command: spawnCmd,
    args: spawnArgs,
    cwd: input.cwd,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !excludedEnvKeys.has(entry[0]),
      ),
    ),
    stdio: { stdin: 0, stdout: 1, stderr: 2 },
  });
  if (stopping) stop();
  let code: number | undefined;
  let pollAttempt = 0;
  while ((code = pollProcessExit(api, child.process)) === undefined) {
    await waitPoll(pollAttempt);
    pollAttempt += 1;
  }
  if (!isJobEmpty(api, child.job)) terminateJob(api, child.job, 143);
  const deadline = Date.now() + 10_000;
  let drainAttempt = 0;
  while (!isJobEmpty(api, child.job) && Date.now() < deadline) {
    await waitPoll(drainAttempt);
    drainAttempt += 1;
  }
  const stopped = isJobEmpty(api, child.job);
  await report({ code, stopped });
  process.exitCode = stopped ? code : 1;
} catch (error) {
  if (child) {
    try { terminateJob(api, child.job, 143); } catch {}
  }
  await report({ error: String(error), stopped: child === undefined }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  process.removeListener('message', stop);
  process.removeListener('disconnect', stop);
  if (process.connected) process.disconnect();
  if (child) {
    closeHandleChecked(api, child.process, '审查进程');
    closeHandleChecked(api, child.job, '审查进程 Job');
  }
}
