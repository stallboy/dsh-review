/** 审查租约状态机。取消或超时后的租约仍会阻塞写入，直到宿主完成收尾或确认释放。 */

import type { AuditMode } from '@dsh-review/protocol';
import { sameRepoRoot } from './store/recovery-store.js';

export const AUDIT_TIMEOUT_HOURS = 3;
export const AUDIT_TIMEOUT_MS = AUDIT_TIMEOUT_HOURS * 60 * 60_000;

export type AuditLeaseState = 'active' | 'releasable' | 'released';

export interface AuditLeaseRecord {
    auditId: string;
    root: string;
    targetPath: string;
    trigger: 'manual' | 'scheduled';
    auditMode?: AuditMode;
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

export class AuditLifecycle {
    private leases: AuditLeaseRecord[] = [];

    constructor(private readonly store: LeaseStore) {}

    async load(): Promise<void> {
        this.leases = await this.store.load();
        // SPEC §5.6 / AC-SCHEDULE-01：Host 重启加载磁盘持久化租约时，原内存执行态已中断，
        // 清理残留 stageProcessActive 并将 active 租约自动降级为 releasable（保持互斥写阻塞，同时开放 /audit/finalize 与 /audit/release）。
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
    }

    /** 将超过 3 小时上限的活动租约转为 releasable（仍阻塞写入直至人工核验释放）。 */
    async expireOverdue(nowMs = Date.now()): Promise<boolean> {
        const mutated: Array<{ lease: AuditLeaseRecord; previous: AuditLeaseState }> = [];
        for (const lease of this.leases) {
            if (lease.state !== 'active') continue;
            const createdMs = Date.parse(lease.createdAt);
            if (Number.isFinite(createdMs) && createdMs + AUDIT_TIMEOUT_MS <= nowMs) {
                mutated.push({ lease, previous: lease.state });
                lease.state = 'releasable';
            }
        }
        if (mutated.length > 0) {
            try {
                await this.store.save(this.leases);
            } catch (error) {
                for (const item of mutated) {
                    item.lease.state = item.previous;
                }
                throw error;
            }
        }
        return mutated.length > 0;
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
        const index = this.leases.findIndex((lease) => lease.auditId === record.auditId);
        if (index >= 0) this.leases[index] = record;
        else this.leases.push(record);
        await this.store.save(this.leases);
        return record;
    }

    async transition(
        auditId: string,
        next: AuditLeaseState,
        commitOutcomeUnknown?: boolean,
    ): Promise<{ changed: boolean; lease: AuditLeaseRecord }> {
        const lease = this.find(auditId);
        if (!lease) throw new LeaseTransitionError(`审查租约不存在：${auditId}`);
        if (
            lease.state === next &&
            (commitOutcomeUnknown === undefined ||
                commitOutcomeUnknown === !!lease.commitOutcomeUnknown)
        ) {
            return { changed: false, lease };
        }
        if (lease.state !== next && !TRANSITIONS[lease.state].includes(next)) {
            throw new LeaseTransitionError(`非法租约迁移：${lease.state} → ${next}（${auditId}）`);
        }
        const previous = lease.state;
        const previousOutcome = lease.commitOutcomeUnknown;
        lease.state = next;
        if (commitOutcomeUnknown) lease.commitOutcomeUnknown = true;
        else if (commitOutcomeUnknown === false) delete lease.commitOutcomeUnknown;
        try {
            await this.store.save(this.leases);
        } catch (error) {
            lease.state = previous;
            if (previousOutcome) lease.commitOutcomeUnknown = true;
            else delete lease.commitOutcomeUnknown;
            throw error;
        }
        return { changed: true, lease };
    }

    async markReleasable(auditId: string): Promise<boolean> {
        const lease = this.find(auditId);
        if (!lease || lease.state !== 'active') return false;
        await this.transition(auditId, 'releasable');
        return true;
    }
}
