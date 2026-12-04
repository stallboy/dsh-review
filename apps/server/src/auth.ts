import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';

export function secret(): string {
    return randomBytes(32).toString('base64url');
}

export function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

/** 同步密码派生：供 CLI、scripts/deploy.ts 引导及 initializeOwned 同步事务调用。 */
export function passwordHash(password: string, salt = secret()): { salt: string; hash: string } {
    return { salt, hash: scryptSync(password, salt, 64).toString('hex') };
}

/** 同步密码比对：保留给 initializeOwned 同步事务与单元测试。 */
export function passwordMatches(password: string, salt: string, hash: string): boolean {
    const expected = Buffer.from(hash, 'hex');
    const actual = scryptSync(password, salt, 64);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 异步密码比对：专供公网热点接口 POST /api/v1/auth/login，避免阻塞 Node 事件循环。 */
export function passwordMatchesAsync(
    password: string,
    salt: string,
    hash: string,
): Promise<boolean> {
    const expected = Buffer.from(hash, 'hex');
    return new Promise<boolean>((resolve, reject) => {
        scrypt(password, salt, 64, (error, actual) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(expected.length === actual.length && timingSafeEqual(expected, actual));
        });
    });
}

export function tokenEquals(actual: unknown, expected: string): boolean {
    if (typeof actual !== 'string') return false;
    const left = Buffer.from(actual, 'utf8');
    const right = Buffer.from(expected, 'utf8');
    return left.length === right.length && timingSafeEqual(left, right);
}

export function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value !== null && typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
            )
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

interface FailureBucket {
    timestamps: number[];
    blockedUntil: number;
}

export interface LoginRateLimiterOptions {
    readonly windowMs?: number;
    readonly maxFailuresPerAccount?: number;
    readonly maxFailuresPerIp?: number;
    readonly maxBuckets?: number;
    readonly now?: () => number;
}

/** 按 IP + username 滑动窗口限流器，防止登录暴力爆破与 scrypt 算力放大 DoS。 */
export class LoginRateLimiter {
    private readonly windowMs: number;
    private readonly maxFailuresPerAccount: number;
    private readonly maxFailuresPerIp: number;
    private readonly maxBuckets: number;
    private readonly now: () => number;
    private readonly buckets = new Map<string, FailureBucket>();

    constructor(options: LoginRateLimiterOptions = {}) {
        this.windowMs = options.windowMs ?? 60_000;
        this.maxFailuresPerAccount = options.maxFailuresPerAccount ?? 10;
        this.maxFailuresPerIp = options.maxFailuresPerIp ?? 25;
        this.maxBuckets = options.maxBuckets ?? 2048;
        this.now = options.now ?? (() => Date.now());
    }

    check(
        ip: string,
        username: string,
    ): { allowed: true } | { allowed: false; retryAfterSec: number } {
        const now = this.now();
        const accountBlocked = this.remainingBlockMs(`acct:${ip}\0${username}`, now);
        const ipBlocked = this.remainingBlockMs(`ip:${ip}`, now);
        const blockedMs = Math.max(accountBlocked, ipBlocked);
        if (blockedMs > 0) {
            return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(blockedMs / 1000)) };
        }
        return { allowed: true };
    }

    recordFailure(ip: string, username: string): void {
        const now = this.now();
        this.bump(`acct:${ip}\0${username}`, this.maxFailuresPerAccount, now);
        this.bump(`ip:${ip}`, this.maxFailuresPerIp, now);
    }

    recordSuccess(ip: string, username: string): void {
        this.buckets.delete(`acct:${ip}\0${username}`);
    }

    private remainingBlockMs(key: string, now: number): number {
        const bucket = this.buckets.get(key);
        if (!bucket) return 0;
        if (bucket.blockedUntil > now) return bucket.blockedUntil - now;
        this.pruneTimestamps(bucket, now);
        if (bucket.timestamps.length === 0) this.buckets.delete(key);
        return 0;
    }

    private bump(key: string, limit: number, now: number): void {
        let bucket = this.buckets.get(key);
        if (!bucket) {
            this.evictIfFull(now);
            bucket = { timestamps: [], blockedUntil: 0 };
            this.buckets.set(key, bucket);
        }
        this.pruneTimestamps(bucket, now);
        bucket.timestamps.push(now);
        if (bucket.timestamps.length >= limit) {
            const overflow = bucket.timestamps.length - limit;
            const backoffMs = Math.min(300_000, 15_000 * 2 ** Math.min(overflow, 4));
            bucket.blockedUntil = Math.max(bucket.blockedUntil, now + backoffMs);
        }
    }

    private pruneTimestamps(bucket: FailureBucket, now: number): void {
        const cutoff = now - this.windowMs;
        while (bucket.timestamps.length > 0 && (bucket.timestamps[0] ?? 0) <= cutoff) {
            bucket.timestamps.shift();
        }
    }

    private evictIfFull(now: number): void {
        if (this.buckets.size < this.maxBuckets) return;
        for (const [key, bucket] of this.buckets) {
            this.pruneTimestamps(bucket, now);
            if (bucket.timestamps.length === 0 && bucket.blockedUntil <= now) {
                this.buckets.delete(key);
            }
            if (this.buckets.size < this.maxBuckets) return;
        }
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }
}
