/** 本轮审查档案 audit.md 读写与不变量校验（唯一契约 schema_version: 1，纯索引模型）。 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
    AUDIT_AUTO_FIX_OUTCOMES,
    isAiReviewPath,
    isRepoRelativePath,
    type AuditAutoFixOutcome,
    type AuditAutoFixSummary,
} from '@dsh-review/protocol';
import {
    AUDIT_ID_PATTERN,
    MONTH_PATTERN,
    parseTime,
    SLUG_PATTERN,
} from '../domain/invariants.js';
import { auditFiles } from './audit-files.js';
import { parseIsoTimestamp } from './frontmatter-parse.js';
import { dump, readMarkdownFrontmatter } from './yaml.js';

export type AuditTrigger = 'manual' | 'scheduled';

export interface AuditFrontmatter {
    schemaVersion: 1;
    auditId: string;
    createdAt: string;
    baseRevision: string;
    scope: string;
    trigger: AuditTrigger;
    previousAudit: string | null;
    /** 本轮新建或有效更新的问题目录 ID 列表（YYYY-MM/<slug>）。 */
    issues: string[];
    /** 本轮审查发起时是否授权阶段二自动修复（既有历史档案缺省 false）。 */
    autoFix?: boolean;
    /** 阶段二不可变自动修复结果账本（既有历史档案缺省 []）。 */
    autoFixes?: AuditAutoFixSummary[];
    extra?: Record<string, unknown>;
}

export interface AuditRecord {
    auditId: string;
    dirPath: string;
    filePath: string;
    meta: AuditFrontmatter;
    body: string;
    parseError?: string;
}

export interface AuditSource {
    listAuditDirs(): Promise<string[]>;
    readAuditText(dirName: string): Promise<string | null>;
}

export { AUDIT_ID_PATTERN };
const REPORT_MARKER_START = '<!-- ai-review:audit-verification -->';
const REPORT_MARKER_END = '<!-- /ai-review:audit-verification -->';

const REQUIRED_AUDIT_KEYS = new Set([
    'schema_version',
    'audit_id',
    'created_at',
    'base_revision',
    'scope',
    'trigger',
    'previous_audit',
    'issues',
]);

const OPTIONAL_AUDIT_KEYS = new Set(['auto_fix', 'auto_fixes']);

const KNOWN_AUDIT_KEYS = new Set([...REQUIRED_AUDIT_KEYS, ...OPTIONAL_AUDIT_KEYS]);

const VALID_AUTO_FIX_OUTCOME_SET = new Set<string>(AUDIT_AUTO_FIX_OUTCOMES);

function parseAutoFixEntry(value: unknown, index: number): AuditAutoFixSummary {
    const field = `auto_fixes[${String(index)}]`;
    if (!isPlainRecord(value)) throw new Error(`字段 ${field} 必须是对象`);
    const id = value['id'];
    if (typeof id !== 'string') throw new Error(`字段 ${field}.id 必须是字符串`);
    const findingId = value['finding_id'];
    if (typeof findingId !== 'string') throw new Error(`字段 ${field}.finding_id 必须是字符串`);
    const optionId = value['option_id'];
    if (typeof optionId !== 'string') throw new Error(`字段 ${field}.option_id 必须是字符串`);
    const patchId = value['patch_id'];
    if (typeof patchId !== 'number' || !Number.isInteger(patchId)) {
        throw new Error(`字段 ${field}.patch_id 必须是整数`);
    }
    const outcome = value['outcome'];
    if (typeof outcome !== 'string' || !VALID_AUTO_FIX_OUTCOME_SET.has(outcome)) {
        throw new Error(`字段 ${field}.outcome 非法：${String(outcome)}`);
    }
    const commitRevision = value['commit_revision'];
    if (commitRevision !== null && typeof commitRevision !== 'string') {
        throw new Error(`字段 ${field}.commit_revision 必须是字符串或 null`);
    }
    const reason = value['reason'];
    if (typeof reason !== 'string') throw new Error(`字段 ${field}.reason 必须是字符串`);
    return {
        id,
        findingId,
        optionId,
        patchId,
        outcome: outcome as AuditAutoFixOutcome,
        commitRevision,
        reason,
    };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof Date)
    );
}

/** 判定审查 scope 是否覆盖给定业务路径集合（every；用于写侧 audit.md.issues 归属校验，scope="." 表示全仓）。 */
export function scopeCovers(scope: string, files: readonly string[]): boolean {
    const normalizedScope = scope
        .trim()
        .replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '');
    if (normalizedScope === '.' || normalizedScope === '') return true;
    if (files.length === 0) return false;
    return files.every((raw) => {
        const file = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
        return file === normalizedScope || file.startsWith(`${normalizedScope}/`);
    });
}

/** 判定审查 scope 与给定业务路径集合是否存在交集（some；用于只读查询与 queryAuditHistory 避免跨目录遗漏）。 */
export function scopeOverlaps(scope: string, files: readonly string[]): boolean {
    const normalizedScope = scope
        .trim()
        .replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '');
    if (normalizedScope === '.' || normalizedScope === '') return true;
    if (files.length === 0) return false;
    return files.some((raw) => {
        const file = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
        return file === normalizedScope || file.startsWith(`${normalizedScope}/`);
    });
}

export function isValidIssueDirId(value: string): boolean {
    const parts = value.split('/');
    return (
        parts.length === 2 &&
        MONTH_PATTERN.test(parts[0] ?? '') &&
        SLUG_PATTERN.test(parts[1] ?? '')
    );
}

export function auditIdTimestampUtc(auditId: string): string | null {
    const match = AUDIT_ID_PATTERN.exec(auditId);
    if (!match) return null;
    const [, y, mo, d, h, mi, s] = match;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}.000Z`;
    const parsed = new Date(iso);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== iso) return null;
    return iso;
}

export function parseAuditMarkdown(text: string): { meta: AuditFrontmatter; body: string } {
    const { doc, body } = readMarkdownFrontmatter(text, 'audit.md');
    if (!isPlainRecord(doc)) throw new Error('audit.md Frontmatter 顶层必须是对象');
    for (const key of REQUIRED_AUDIT_KEYS) {
        if (!Object.hasOwn(doc, key)) throw new Error(`audit.md 缺少必填顶层字段：${key}`);
    }
    if (doc['schema_version'] !== 1) {
        throw new Error(
            `audit.md 仅支持 schema_version: 1（当前为 ${String(doc['schema_version'])}）`,
        );
    }
    const auditId = doc['audit_id'];
    if (typeof auditId !== 'string' || !auditId.trim()) {
        throw new Error('audit_id 必须是非空字符串');
    }
    const rawCreated = doc['created_at'];
    if (typeof rawCreated !== 'string') {
        throw new Error('created_at 必须是非空含时区 ISO-8601 字符串');
    }
    const createdAt = parseIsoTimestamp(rawCreated);
    if (!createdAt) {
        throw new Error('created_at 不是合法的含时区 ISO-8601 时间戳');
    }
    const baseRevision = doc['base_revision'];
    if (typeof baseRevision !== 'string' || !baseRevision.trim()) {
        throw new Error('base_revision 必须是非空字符串');
    }
    const scope = doc['scope'];
    if (typeof scope !== 'string' || !scope.trim()) throw new Error('scope 必须是非空字符串');
    const trigger = doc['trigger'];
    if (trigger !== 'manual' && trigger !== 'scheduled') {
        throw new Error(`trigger 非法：${String(trigger)}`);
    }
    const previousAudit = doc['previous_audit'];
    if (previousAudit !== null && typeof previousAudit !== 'string') {
        throw new Error('previous_audit 必须是字符串或 null');
    }
    const rawIssues = doc['issues'];
    if (!Array.isArray(rawIssues) || rawIssues.some((item) => typeof item !== 'string')) {
        throw new Error('issues 必须是字符串数组');
    }
    let autoFix = false;
    if (doc['auto_fix'] !== undefined) {
        if (typeof doc['auto_fix'] !== 'boolean') {
            throw new Error('auto_fix 必须是布尔值');
        }
        autoFix = doc['auto_fix'];
    }
    let autoFixes: AuditAutoFixSummary[] = [];
    if (doc['auto_fixes'] !== undefined) {
        if (!Array.isArray(doc['auto_fixes'])) {
            throw new Error('auto_fixes 必须是数组');
        }
        autoFixes = doc['auto_fixes'].map((item, idx) => parseAutoFixEntry(item, idx));
    }
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc)) {
        if (!KNOWN_AUDIT_KEYS.has(k)) extra[k] = v;
    }
    return {
        meta: {
            schemaVersion: 1,
            auditId,
            createdAt,
            baseRevision,
            scope,
            trigger,
            previousAudit,
            issues: rawIssues as string[],
            autoFix,
            autoFixes,
            ...(Object.keys(extra).length > 0 ? { extra } : {}),
        },
        body,
    };
}

export function serializeAuditMarkdown(meta: AuditFrontmatter, body: string): string {
    const autoFixes = (meta.autoFixes ?? []).map((entry) => ({
        id: entry.id,
        finding_id: entry.findingId,
        option_id: entry.optionId,
        patch_id: entry.patchId,
        outcome: entry.outcome,
        commit_revision: entry.commitRevision,
        reason: entry.reason,
    }));
    const ordered: Record<string, unknown> = {
        schema_version: 1,
        audit_id: meta.auditId,
        created_at: meta.createdAt,
        base_revision: meta.baseRevision,
        scope: meta.scope,
        trigger: meta.trigger,
        previous_audit: meta.previousAudit,
        issues: meta.issues,
        auto_fix: meta.autoFix === true,
        auto_fixes: autoFixes,
        ...(meta.extra ?? {}),
    };
    const yamlText = dump(ordered, { lineWidth: -1, noRefs: true, sortKeys: false });
    const normalizedBody = body.replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\s*$/, '');
    return `---\n${yamlText}---\n\n${normalizedBody}\n`;
}

/** I2 / I13 / I15：校验 audit.md 结构、时间戳一致性、scope 合法性与纯索引约束。 */
export function auditInvariantErrors(
    meta: AuditFrontmatter,
    dirName: string,
    body?: string,
): string[] {
    const errors: string[] = [];
    if (meta.schemaVersion !== 1) errors.push('audit.md 仅支持 schema_version: 1');
    if (!AUDIT_ID_PATTERN.test(dirName)) errors.push(`审查档案目录名格式非法：${dirName}`);
    if (meta.auditId !== dirName) {
        errors.push(`audit_id（${meta.auditId}）与目录名（${dirName}）不一致`);
    }

    const createdMs = parseTime(meta.createdAt, 'created_at', errors);
    const idUtc = auditIdTimestampUtc(meta.auditId);
    if (!idUtc) {
        errors.push(`audit_id 的时间戳部分无效：${meta.auditId}`);
    } else if (createdMs !== null) {
        const createdSecond = new Date(Math.floor(createdMs / 1000) * 1000).toISOString();
        if (createdSecond !== idUtc) {
            errors.push(
                `created_at 的 UTC 秒级时刻（${createdSecond}）必须与 audit_id（${idUtc}）一致`,
            );
        }
    }

    if (!meta.baseRevision.trim()) errors.push('base_revision 不能为空');
    if (meta.scope !== '.') {
        if (
            !isRepoRelativePath(meta.scope) ||
            isAiReviewPath(meta.scope) ||
            meta.scope.startsWith('./') ||
            meta.scope.endsWith('/')
        ) {
            errors.push(`scope 非法：${meta.scope}`);
        }
    }
    if (meta.previousAudit !== null && !AUDIT_ID_PATTERN.test(meta.previousAudit)) {
        errors.push(`previous_audit 格式非法：${meta.previousAudit}`);
    }

    const seen = new Set<string>();
    for (const id of meta.issues) {
        if (!isValidIssueDirId(id)) {
            errors.push(`issues 包含非法的问题目录 ID：${id}`);
            continue;
        }
        if (seen.has(id)) errors.push(`issues 存在重复问题 ID：${id}`);
        seen.add(id);
    }

    const autoFix = meta.autoFix === true;
    const autoFixes = meta.autoFixes ?? [];
    if (!autoFix && autoFixes.length > 0) {
        errors.push('I15: auto_fix 为 false 时 auto_fixes 必须为空数组');
    }
    const seenAutoFixIds = new Set<string>();
    autoFixes.forEach((entry, idx) => {
        const prefix = `auto_fixes[${String(idx)}]`;
        if (!seen.has(entry.id)) {
            errors.push(`I15: ${prefix}.id（${entry.id}）必须属于本轮 issues[]`);
        }
        if (seenAutoFixIds.has(entry.id)) {
            errors.push(`I15: auto_fixes 存在重复 id：${entry.id}`);
        }
        seenAutoFixIds.add(entry.id);
        if (!entry.findingId.trim()) errors.push(`I15: ${prefix}.finding_id 不能为空`);
        if (!entry.optionId.trim()) errors.push(`I15: ${prefix}.option_id 不能为空`);
        if (!Number.isInteger(entry.patchId) || entry.patchId < 1) {
            errors.push(`I15: ${prefix}.patch_id 必须是正整数`);
        }
        if (!VALID_AUTO_FIX_OUTCOME_SET.has(entry.outcome)) {
            errors.push(`I15: ${prefix}.outcome 非法：${String(entry.outcome)}`);
        }
        if (entry.outcome === 'committed') {
            if (!entry.commitRevision || !entry.commitRevision.trim()) {
                errors.push(`I15: ${prefix}.outcome 为 committed 时 commit_revision 必填`);
            }
        } else if (entry.commitRevision !== null) {
            errors.push(`I15: ${prefix}.outcome 非 committed 时 commit_revision 必须为 null`);
        }
        if (!entry.reason.trim()) errors.push(`I15: ${prefix}.reason 不能为空`);
    });

    if (body !== undefined) {
        const startMatches = body.match(new RegExp(REPORT_MARKER_START, 'g')) ?? [];
        const endMatches = body.match(new RegExp(REPORT_MARKER_END, 'g')) ?? [];
        if (
            startMatches.length > 1 ||
            endMatches.length > 1 ||
            startMatches.length !== endMatches.length
        ) {
            errors.push('audit.md 正文中的插件核验标记块必须至多出现一次且成对闭合');
        } else if (startMatches.length === 1) {
            const startIndex = body.indexOf(REPORT_MARKER_START);
            const endIndex = body.indexOf(REPORT_MARKER_END);
            if (startIndex < 0 || endIndex < 0 || startIndex >= endIndex) {
                errors.push('audit.md 正文中的插件核验标记块起止顺序非法');
            }
        }
    }

    return errors;
}

export function upsertAuditVerificationBlock(text: string, block: string): string {
    const pattern = new RegExp(`${REPORT_MARKER_START}[\\s\\S]*?${REPORT_MARKER_END}`);
    const wrapped = `${REPORT_MARKER_START}\n${block.trim()}\n${REPORT_MARKER_END}`;
    if (pattern.test(text)) return text.replace(pattern, () => wrapped);
    return `${text.replace(/\s+$/, '')}\n\n${wrapped}\n`;
}

function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

export function slugifyAuditScope(targetPath: string): string {
    const cleaned = (targetPath || 'repo')
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, '')
        .slice(0, 40);
    return cleaned && SLUG_PATTERN.test(cleaned) ? cleaned : 'repo';
}

export class AuditArchive {
    readonly auditsDir: string;

    constructor(readonly repoRoot: string) {
        this.auditsDir = path.join(repoRoot, '.ai-review', 'audits');
    }

    auditFilePath(auditId: string): string {
        return path.join(this.auditsDir, auditId, 'audit.md');
    }

    async nextAuditId(targetPath: string, now: Date = new Date()): Promise<string> {
        const slug = slugifyAuditScope(targetPath);
        const stamp = `${String(now.getUTCFullYear())}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`;
        const base = `${stamp}-${slug}`;
        const existing = new Set(await this.listDirsFromFs());
        if (!existing.has(base)) return base;
        for (let suffix = 2; suffix < 1000; suffix += 1) {
            const candidate = `${base}-${String(suffix)}`;
            if (!existing.has(candidate)) return candidate;
        }
        throw new Error(`同秒审查档案数量超限：${base}`);
    }

    private async listDirsFromFs(): Promise<string[]> {
        try {
            const entries = await readdir(this.auditsDir, { withFileTypes: true });
            return entries.filter((e) => e.isDirectory()).map((e) => e.name);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
    }

    async writeAudit(meta: AuditFrontmatter, body: string): Promise<void> {
        const errors = auditInvariantErrors(meta, meta.auditId, body);
        if (errors.length > 0) throw new Error(`审查档案不变量失败：${errors.join('；')}`);
        const relPath = `.ai-review/audits/${meta.auditId}/audit.md`;
        await auditFiles(this.repoRoot, {
            op: 'write',
            paths: [relPath],
            text: serializeAuditMarkdown(meta, body),
        });
    }

    async list(source?: AuditSource): Promise<AuditRecord[]> {
        const dirs = source ? await source.listAuditDirs() : await this.listDirsFromFs();
        const records: AuditRecord[] = [];
        for (const dirName of [...dirs].sort().reverse()) {
            const dirPath = path.join(this.auditsDir, dirName);
            const filePath = path.join(dirPath, 'audit.md');
            try {
                const text = source
                    ? await source.readAuditText(dirName)
                    : await readFile(filePath, 'utf8').catch((err: NodeJS.ErrnoException) =>
                          err.code === 'ENOENT' ? null : Promise.reject(err),
                      );
                if (text === null) continue;
                const { meta, body } = parseAuditMarkdown(text);
                const errors = auditInvariantErrors(meta, dirName, body);
                records.push({
                    auditId: dirName,
                    dirPath,
                    filePath,
                    meta,
                    body,
                    ...(errors.length > 0 ? { parseError: errors.join('；') } : {}),
                });
            } catch (error) {
                records.push({
                    auditId: dirName,
                    dirPath,
                    filePath,
                    meta: {
                        schemaVersion: 1,
                        auditId: dirName,
                        createdAt: '',
                        baseRevision: '',
                        scope: '.',
                        trigger: 'manual',
                        previousAudit: null,
                        issues: [],
                    },
                    body: '',
                    parseError: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return records;
    }

    async get(auditId: string, source?: AuditSource): Promise<AuditRecord | null> {
        // 防路径穿越：拒绝任何不符合 AUDIT_ID_PATTERN 的目录参数。
        if (!AUDIT_ID_PATTERN.test(auditId)) return null;
        const text = source
            ? await source.readAuditText(auditId)
            : await readFile(this.auditFilePath(auditId), 'utf8').catch(
                  (err: NodeJS.ErrnoException) =>
                      err.code === 'ENOENT' ? null : Promise.reject(err),
              );
        if (text === null) return null;
        const dirPath = path.join(this.auditsDir, auditId);
        const filePath = path.join(dirPath, 'audit.md');
        const { meta, body } = parseAuditMarkdown(text);
        const errors = auditInvariantErrors(meta, auditId, body);
        return {
            auditId,
            dirPath,
            filePath,
            meta,
            body,
            ...(errors.length > 0 ? { parseError: errors.join('；') } : {}),
        };
    }

    async read(auditId: string, source?: AuditSource): Promise<AuditRecord> {
        const record = await this.get(auditId, source);
        if (!record) throw new Error(`审查档案不存在：${auditId}`);
        return record;
    }
}
