/**
 * 分阶段审查基线源码证据核验、归档取证产物校验与子阶段交接强还原（I12 / I18）。
 */

import { lstat, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { IssueEvidence } from '../domain/types.js';
import { isPathInsideDir } from '../runtime/paths.js';
import type { VcsAdapter } from '../vcs/index.js';
import { cleanAuditRootFiles, oneLine, validSourcePath } from '../store/stage-artifacts.js';
import type { AuditStageState, VerifiedArtifact } from './stage-state.js';

/** 在当前固定基线上独立核验代码证据（路径、行号与精确原文子串）。 */
export async function verifyEvidenceList(
    vcs: VcsAdapter,
    baseRevision: string,
    rawList: unknown,
): Promise<{ valid: IssueEvidence[]; errors: string[] }> {
    if (!Array.isArray(rawList)) return { valid: [], errors: ['evidence 必须是数组'] };
    const valid: IssueEvidence[] = [];
    const errors: string[] = [];

    for (let i = 0; i < rawList.length; i += 1) {
        const item = rawList[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            errors.push(`evidence[${String(i)}] 必须是对象`);
            continue;
        }
        const rec = item as Record<string, unknown>;
        const file =
            typeof rec['path'] === 'string'
                ? rec['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                : '';
        const line =
            typeof rec['line'] === 'number' && Number.isInteger(rec['line']) ? rec['line'] : 0;
        const excerpt = typeof rec['excerpt'] === 'string' ? rec['excerpt'].trim() : '';
        const reason = typeof rec['reason'] === 'string' ? rec['reason'].trim() : '';

        if (!file || !validSourcePath(file)) {
            errors.push(`evidence[${String(i)}].path 非法：${file}`);
            continue;
        }
        if (line < 1 || !excerpt || !reason) {
            errors.push(`evidence[${String(i)}] 缺少合法 line / excerpt / reason`);
            continue;
        }
        const content = await vcs.readFileAt(baseRevision, file).catch(() => null);
        if (content === null) {
            errors.push(`evidence[${String(i)}] 在基线 ${baseRevision} 下不存在：${file}`);
            continue;
        }
        const lines = content.replace(/\r\n/g, '\n').split('\n');
        const actualLine = lines[line - 1];
        if (actualLine === undefined || !actualLine.includes(excerpt)) {
            errors.push(
                `evidence[${String(i)}] 行号 ${file}:${String(line)} 未包含声明原文 "${excerpt.slice(0, 60)}"`,
            );
            continue;
        }
        valid.push({ path: file, line, excerpt, reason });
    }

    return { valid, errors };
}

/** 校验归档在本轮 `.ai-review/audits/<auditId>/evidence/` 下的复现产物引用（与基线源码 `evidence[]` 严格分离）。 */
export async function verifyArtifactList(
    root: string,
    auditId: string,
    rawList: unknown,
): Promise<{ valid: VerifiedArtifact[]; errors: string[] }> {
    if (rawList === undefined || rawList === null) return { valid: [], errors: [] };
    if (!Array.isArray(rawList)) return { valid: [], errors: ['artifacts 必须是数组'] };
    const valid: VerifiedArtifact[] = [];
    const errors: string[] = [];
    const expectedPrefix = `.ai-review/audits/${auditId}/evidence/`;
    const realRoot = await realpath(root);
    const evidenceRootAbs = path.resolve(realRoot, expectedPrefix);
    const realEvidenceRoot = await realpath(evidenceRootAbs).catch(() => null);

    for (let i = 0; i < rawList.length; i += 1) {
        const item = rawList[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            errors.push(`artifacts[${String(i)}] 必须是对象`);
            continue;
        }
        const rec = item as Record<string, unknown>;
        const rel =
            typeof rec['path'] === 'string'
                ? rec['path'].trim().replaceAll('\\', '/').replace(/^\.\//, '')
                : '';
        const summary = typeof rec['summary'] === 'string' ? oneLine(rec['summary']) : '';
        if (!rel || !summary || !rel.startsWith(expectedPrefix) || /[\\:\r\n\0]/.test(rel)) {
            errors.push(
                `artifacts[${String(i)}] 路径必须位于 ${expectedPrefix} 内且附带非空 summary`,
            );
            continue;
        }
        if (!realEvidenceRoot) {
            errors.push(`artifacts[${String(i)}] 对应归档目录尚未创建：${rel}`);
            continue;
        }
        const abs = path.resolve(realRoot, rel);
        const linfo = await lstat(abs).catch(() => null);
        if (!linfo || linfo.isSymbolicLink() || !linfo.isFile()) {
            errors.push(`artifacts[${String(i)}] 文件不存在或为非法符号链接：${rel}`);
            continue;
        }
        const realTarget = await realpath(abs).catch(() => null);
        if (
            !realTarget ||
            realTarget === realEvidenceRoot ||
            !isPathInsideDir(realEvidenceRoot, realTarget)
        ) {
            errors.push(`artifacts[${String(i)}] 路径越界：${rel}`);
            continue;
        }
        const finfo = await stat(realTarget).catch(() => null);
        if (!finfo || finfo.size <= 0) {
            errors.push(`artifacts[${String(i)}] 归档文件为空：${rel}`);
            continue;
        }
        valid.push({ path: rel, summary });
    }
    return { valid, errors };
}

/**
 * I18：子阶段交接前强制还原所有非 `.ai-review/` 改动、清空 `.ai-review/.tmp/`、
 * 清理本轮审计根目录的非 evidence 残留文件并核验业务工作区干净；
 * 失败时置粘滞脏态阻断后续阶段与发布并持久化记录。
 */
export async function cleanupAfterSubStage(state: AuditStageState): Promise<void> {
    const { vcs, root, auditId } = state.options;
    try {
        await vcs.revertBusinessWorkspace();
        await rm(path.join(root, '.ai-review', '.tmp'), {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 50,
        });
        const removedRootFiles = await cleanAuditRootFiles(root, auditId);
        if (removedRootFiles.length > 0) {
            state.emitLog(
                `已清理子阶段写入本轮审计根目录的非 evidence 文件：${removedRootFiles.join(', ')}（有效取证材料请归档至 .ai-review/audits/${auditId}/evidence/）`,
                { removedRootFiles },
            );
        }
        const clean = await vcs.ensureCleanWorkspace();
        if (!clean.clean) {
            throw new Error(
                `子阶段交接还原后工作区仍存在非 .ai-review/ 残留：${clean.dirtyPaths.join(', ') || clean.message}`,
            );
        }
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!state.dirtyWorkspaceReason) {
            state.dirtyWorkspaceReason = `子阶段交接还原失败，工作区处于脏态，已阻断后续阶段与发布：${detail}`;
            await state.persist();
        }
        throw new Error(state.dirtyWorkspaceReason);
    }
}
