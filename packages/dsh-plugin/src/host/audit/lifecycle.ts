/**
 * 审查租约状态机（AC-SCHEDULE-01 / I16）：
 * - 取消或超时后的租约仍会阻塞写入，直到宿主完成收尾或确认释放；
 * - 引入串行 `saveQueue` 消除并发写盘乱序覆盖；
 * - 提供不可变 `patchLease()` 与失败回滚快照，统一收敛停机守卫。
 */

import type {
    AuditAutoFixSummary,
    AuditLeasePhase,
    AuditMode,
} from '@dsh-review/protocol';
import { sameRepoRoot } from '../store/recovery-store.js';

export const AUDIT_TIMEOUT_HOURS = 3;
export const AUDIT_TIMEOUT_MS = AUDIT_TIMEOUT_HOURS * 60 * 60_000;

export type AuditLeaseState = 'active' | 'releasable' | 'released';

export interface AuditLeaseRecord {
    auditId: string;
    root: string;
    targetPath: string;
    trigger: 'manual' | 'scheduled';
    auditMode?: AuditMode;
    autoFix?: boolean;
    phase?: AuditLeasePhase;
    stage1CommitRevision?: string;
    autoFixResults?: AuditAutoFixSummary[];
    baseRevision: string;
    svnUrl?: string;
    owner: string;
    createdAt: string;
    candidateIdsBefore: string[];
    state: AuditLeaseState;
    sessionId?: string;
    commandId?: string;
    stageProcessActive?: true;
    stageSeal?: Record<string, string>;
    publishedIssueIds?: string[];
    commitOutcomeUnknown?: true;
}

export type AuditLeasePatch = {
    sessionId?: string | undefined;
    stageProcessActive?: true | undefined;
    stageSeal?: Record<string, string> | undefined;
    publishedIssueIds?: string[] | undefined;
    phase?: AuditLeasePhase | undefined;
    stage1CommitRevision?: string | undefined;
    autoFixResults?: AuditAutoFixSummary[] | undefined;
};

export type BlockingLease = AuditLeaseRecord & { state: 'active' | 'releasable' };

const TRANSITIONS: Record<AuditLeaseState, AuditLeaseState[]> = {
    active: ['releasable', 'released'],
    releasable: ['released'],
    released: [],
};

export class LeaseTransitionError extends Error {}

export interface LeaseStore {
    load(): Promise<AuditLeaseRecord[]>;
    save(leases: AuditLeaseRecord[]): Promise<void>;
}

function cloneLease(lease: AuditLeaseRecord): AuditLeaseRecord {
    return {
        ...lease,
        candidateIdsBefore: [...lease.candidateIdsBefore],
        ...(lease.stageSeal ? { stageSeal: { ...lease.stageSeal } } : {}),
        ...(lease.publishedIssueIds ? { publishedIssueIds: [...lease.publishedIssueIds] } : {}),
        ...(lease.autoFixResults
            ? { autoFixResults: lease.autoFixResults.map((item) => ({ ...item })) }
            : {}),
    };
}

export class AuditLifecycle {
    private leases: AuditLeaseRecord[] = [];
    private saveQueue: Promise<unknown> = Promise.resolve();
    private closed = false;

    constructor(private readonly store: LeaseStore) {}

    /** 标记宿主停机：停机后禁止一切新的租约落盘变更。 */
    markClosed(): void {
        this.closed = true;
    }

    private assertWritable(): void {
        if (this.closed) {
            throw new LeaseTransitionError('Host 已停止，禁止继续修改审查租约');
        }
    }

    private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
        const next = this.saveQueue.then(task, task);
        this.saveQueue = next.catch(() => undefined);
        return next;
    }

    async load(): Promise<void> {
        return this.enqueueMutation(async () => {
            this.leases = await this.store.load();
            let changed = false;
            for (const lease of this.leases) {
                if (lease.stageProcessActive) {
                    delete lease.stageProcessActive;
                    changed = true;
                }
                if (lease.state === 'active') {
                    lease.state = 'releasable';
                    changed = true;
                }
            }
            if (changed) {
                try {
                    await this.store.save(this.leases);
                } catch {
                    // 磁盘写失败时保留内存 releasable 状态继续阻塞写入（fail-closed），避免启动崩溃。
                }
            }
        });
    }

    /** 将超过 3 小时上限的活动租约转为 releasable（仍阻塞写入直至人工核验释放）。 */
    async expireOverdue(nowMs = Date.now()): Promise<boolean> {
        return this.enqueueMutation(async () => {
            if (this.closed) return false;
            const snapshot = this.leases.map(cloneLease);
            let changed = false;
            for (const lease of this.leases) {
                if (lease.state !== 'active') continue;
                const createdMs = Date.parse(lease.createdAt);
                if (Number.isFinite(createdMs) && createdMs + AUDIT_TIMEOUT_MS <= nowMs) {
                    lease.state = 'releasable';
                    changed = true;
                }
            }
            if (changed) {
                try {
                    await this.store.save(this.leases);
                } catch (error) {
                    this.leases = snapshot;
                    throw error;
                }
            }
            return changed;
        });
    }

    all(): readonly AuditLeaseRecord[] {
        return this.leases;
    }

    find(auditId: string): AuditLeaseRecord | undefined {
        return this.leases.find((lease) => lease.auditId === auditId);
    }

    blockingLeaseFor(root: string): BlockingLease | undefined {
        return this.leases.find(
            (lease): lease is BlockingLease =>
                sameRepoRoot(lease.root, root) && lease.state !== 'released',
        );
    }

    anyBlocking(): BlockingLease | undefined {
        return this.leases.find((lease): lease is BlockingLease => lease.state !== 'released');
    }

    async create(record: AuditLeaseRecord): Promise<AuditLeaseRecord> {
        return this.enqueueMutation(async () => {
            this.assertWritable();
            const snapshot = this.leases.map(cloneLease);
            const copy = cloneLease(record);
            const index = this.leases.findIndex((lease) => lease.auditId === copy.auditId);
            if (index >= 0) this.leases[index] = copy;
            else this.leases.push(copy);
            try {
                await this.store.save(this.leases);
            } catch (error) {
                this.leases = snapshot;
                throw error;
            }
            return copy;
        });
    }

    /** 不可变地局部更新租约元数据（sessionId / stageProcessActive / stageSeal / publishedIssueIds），写盘失败自动回滚快照。 */
    async patchLease(auditId: string, patch: AuditLeasePatch): Promise<AuditLeaseRecord> {
        return this.enqueueMutation(async () => {
            this.assertWritable();
            const index = this.leases.findIndex((lease) => lease.auditId === auditId);
            const existing = index >= 0 ? this.leases[index] : undefined;
            if (!existing) throw new LeaseTransitionError(`审查租约不存在：${auditId}`);
            const snapshot = this.leases.map(cloneLease);
            const next = cloneLease(existing);
            if ('sessionId' in patch) {
                if (patch.sessionId) next.sessionId = patch.sessionId;
                else delete next.sessionId;
            }
            if ('stageProcessActive' in patch) {
                if (patch.stageProcessActive) next.stageProcessActive = true;
                else delete next.stageProcessActive;
            }
            if ('stageSeal' in patch) {
                if (patch.stageSeal) next.stageSeal = { ...patch.stageSeal };
                else delete next.stageSeal;
            }
            if ('publishedIssueIds' in patch) {
                if (patch.publishedIssueIds) next.publishedIssueIds = [...patch.publishedIssueIds];
                else delete next.publishedIssueIds;
            }
            if ('phase' in patch) {
                if (patch.phase) next.phase = patch.phase;
                else delete next.phase;
            }
            if ('stage1CommitRevision' in patch) {
                if (patch.stage1CommitRevision) {
                    next.stage1CommitRevision = patch.stage1CommitRevision;
                } else delete next.stage1CommitRevision;
            }
            if ('autoFixResults' in patch) {
                if (patch.autoFixResults) {
                    next.autoFixResults = patch.autoFixResults.map((item) => ({ ...item }));
                } else delete next.autoFixResults;
            }
            this.leases[index] = next;
            try {
                await this.store.save(this.leases);
            } catch (error) {
                this.leases = snapshot;
                throw error;
            }
            return next;
        });
    }

    async transition(
        auditId: string,
        next: AuditLeaseState,
        commitOutcomeUnknown?: boolean,
    ): Promise<{ changed: boolean; lease: AuditLeaseRecord }> {
        return this.enqueueMutation(async () => {
            this.assertWritable();
            const index = this.leases.findIndex((lease) => lease.auditId === auditId);
            const current = index >= 0 ? this.leases[index] : undefined;
            if (!current) throw new LeaseTransitionError(`审查租约不存在：${auditId}`);
            if (
                current.state === next &&
                (commitOutcomeUnknown === undefined ||
                    commitOutcomeUnknown === !!current.commitOutcomeUnknown)
            ) {
                return { changed: false, lease: current };
            }
            if (current.state !== next && !TRANSITIONS[current.state].includes(next)) {
                throw new LeaseTransitionError(
                    `非法租约迁移：${current.state} → ${next}（${auditId}）`,
                );
            }
            const snapshot = this.leases.map(cloneLease);
            const updated = cloneLease(current);
            updated.state = next;
            if (commitOutcomeUnknown) updated.commitOutcomeUnknown = true;
            else if (commitOutcomeUnknown === false) delete updated.commitOutcomeUnknown;
            this.leases[index] = updated;
            try {
                await this.store.save(this.leases);
            } catch (error) {
                this.leases = snapshot;
                throw error;
            }
            return { changed: true, lease: updated };
        });
    }

    async markReleasable(auditId: string): Promise<boolean> {
        return this.enqueueMutation(async () => {
            if (this.closed) return false;
            const index = this.leases.findIndex((lease) => lease.auditId === auditId);
            const current = index >= 0 ? this.leases[index] : undefined;
            if (current?.state !== 'active') return false;
            const snapshot = this.leases.map(cloneLease);
            const updated = cloneLease(current);
            updated.state = 'releasable';
            this.leases[index] = updated;
            try {
                await this.store.save(this.leases);
            } catch (error) {
                this.leases = snapshot;
                throw error;
            }
            return true;
        });
    }
}
