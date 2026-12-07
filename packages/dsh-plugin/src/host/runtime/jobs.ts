import { randomUUID } from 'node:crypto';
import type {
    ApprovalStage,
    ApprovalStageEntry,
    CommandStage,
    CommandStageEntry,
    JobRecord,
} from '../domain/types.js';
import type { TaskDebugLogStore } from './task-debug-log.js';

export type JobType = JobRecord['type'];

const MAX_JOBS = 40;
const MAX_LOG_LINES = 4000;

const LOCAL_APPROVE_STAGES: readonly ApprovalStage[] = [
    'workspace_check',
    'sync',
    'apply',
    'agent_assist',
    'gate_checks',
    'commit',
];

export interface JobContext {
    id: string;
    log: (line: string) => void;
    debug: (line: string) => void;
    setStage: (stage: CommandStage, status: CommandStageEntry['status'], detail?: string) => void;
    signal: AbortSignal;
}

export interface JobManagerOptions {
    debugLogStore?: TaskDebugLogStore;
    resolveCommandId?: () => string | undefined;
}

export interface JobIncrementalView {
    job: JobRecord;
    log: string[];
    logOffset: number;
    totalLogLines: number;
    earliestLogOffset: number;
    logResetRequired: boolean;
}

export class JobManager {
    private readonly jobs = new Map<string, JobRecord>();
    private readonly controllers = new Map<string, AbortController>();
    private readonly commandIds = new Map<string, string>();

    constructor(private readonly options: JobManagerOptions = {}) {}

    start(
        type: JobType,
        task: (ctx: JobContext) => Promise<unknown>,
        startOptions?: { commandId?: string },
    ): JobRecord {
        const id = `job-${Date.now().toString(36)}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const controller = new AbortController();
        this.controllers.set(id, controller);
        const commandId = startOptions?.commandId ?? this.options.resolveCommandId?.();
        if (commandId) this.commandIds.set(id, commandId);
        const record: JobRecord = {
            id,
            type,
            status: 'running',
            startedAt: new Date().toISOString(),
            ...(type === 'approve'
                ? {
                      stages: LOCAL_APPROVE_STAGES.map(
                          (stage): ApprovalStageEntry => ({ stage, status: 'pending' }),
                      ),
                  }
                : {}),
            log: [],
            logStartOffset: 0,
        };
        this.jobs.set(id, record);
        this.prune();
        const log = (line: string): void => this.appendLog(id, line);
        const debug = (line: string): void => this.appendDebugLog(id, line);
        const setStage = (
            stage: CommandStage,
            status: CommandStageEntry['status'],
            detail?: string,
        ): void => {
            this.updateStage(id, stage, status, detail);
        };
        void (async () => {
            try {
                record.result = await task({ id, log, debug, setStage, signal: controller.signal });
                record.status = 'succeeded';
            } catch (error) {
                record.status = 'failed';
                record.error = error instanceof Error ? error.message : String(error);
                log(`失败：${record.error}`);
            } finally {
                this.controllers.delete(id);
                record.finishedAt = new Date().toISOString();
            }
        })();
        return record;
    }

    updateStage(
        id: string,
        stage: CommandStage,
        status: CommandStageEntry['status'],
        detail?: string,
    ): void {
        const record = this.jobs.get(id);
        if (!record) return;
        record.stage = stage;
        const stages = record.stages ?? [];
        if (!record.stages) record.stages = stages;
        const now = new Date().toISOString();
        let entry = stages.find((item) => item.stage === stage);
        if (!entry) {
            entry = { stage, status };
            stages.push(entry);
        }
        entry.status = status;
        if (status === 'running') {
            entry.startedAt = now;
            delete entry.finishedAt;
        } else if (status === 'completed' || status === 'skipped' || status === 'failed') {
            entry.startedAt ??= now;
            entry.finishedAt = now;
        }
        if (detail !== undefined) {
            entry.detail = detail;
        } else if (status === 'running') {
            delete entry.detail;
        }
    }

    appendLog(id: string, line: string): void {
        const record = this.jobs.get(id);
        if (!record) return;
        record.log.push(line);
        record.logStartOffset ??= 0;
        if (record.log.length > MAX_LOG_LINES) {
            const dropped = record.log.length - MAX_LOG_LINES;
            record.log.splice(0, dropped);
            record.logStartOffset += dropped;
        }
        const commandId = this.commandIds.get(id);
        if (commandId) {
            this.options.debugLogStore?.append(commandId, 'info', line);
        }
    }

    /** 仅写入节点本地任务调试日志，严禁混入常态上报的 Job.log（AC-TASK-LOG-01）。 */
    appendDebugLog(id: string, line: string): void {
        if (!this.jobs.has(id)) return;
        const commandId = this.commandIds.get(id);
        if (commandId) {
            this.options.debugLogStore?.append(commandId, 'debug', line);
        }
    }

    abort(id: string): boolean {
        const controller = this.controllers.get(id);
        if (!controller) return false;
        controller.abort();
        return true;
    }

    /** 宿主关闭或停机时统一中止全部在途后台任务。 */
    abortAll(): void {
        for (const controller of this.controllers.values()) {
            controller.abort();
        }
    }

    private prune(): void {
        if (this.jobs.size <= MAX_JOBS) return;
        const finished = [...this.jobs.values()]
            .filter((job) => job.status !== 'running')
            .sort((left, right) =>
                (left.finishedAt ?? left.startedAt).localeCompare(
                    right.finishedAt ?? right.startedAt,
                ),
            );
        for (const job of finished.slice(0, this.jobs.size - MAX_JOBS)) {
            this.jobs.delete(job.id);
            this.commandIds.delete(job.id);
        }
    }

    get(id: string): JobRecord | undefined {
        return this.jobs.get(id);
    }

    /** 单调递增绝对行序号，窗口截断时提示 logResetRequired 而非丢行。 */
    getIncremental(id: string, since?: number): JobIncrementalView | undefined {
        const job = this.jobs.get(id);
        if (!job) return undefined;
        const earliest = job.logStartOffset ?? 0;
        const total = earliest + job.log.length;
        if (since === undefined || !Number.isFinite(since) || since < 0) {
            return {
                job,
                log: [...job.log],
                logOffset: total,
                totalLogLines: total,
                earliestLogOffset: earliest,
                logResetRequired: false,
            };
        }
        if (since < earliest) {
            return {
                job,
                log: [...job.log],
                logOffset: total,
                totalLogLines: total,
                earliestLogOffset: earliest,
                logResetRequired: true,
            };
        }
        const startIdx = Math.min(job.log.length, Math.max(0, since - earliest));
        return {
            job,
            log: job.log.slice(startIdx),
            logOffset: total,
            totalLogLines: total,
            earliestLogOffset: earliest,
            logResetRequired: false,
        };
    }

    list(): JobRecord[] {
        return [...this.jobs.values()].sort((left, right) =>
            right.startedAt.localeCompare(left.startedAt),
        );
    }
}
