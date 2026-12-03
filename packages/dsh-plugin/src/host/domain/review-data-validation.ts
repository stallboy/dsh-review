import path from 'node:path';
import { auditInvariantErrors, parseAuditMarkdown } from '../store/audit-archive.js';
import { parseReviewMarkdown } from '../store/frontmatter.js';
import { quickReviewInvariants } from './invariants.js';
import type { ReviewSections } from './types.js';

const REQUIRED_REVIEW_SECTIONS: ReadonlyArray<{ key: keyof ReviewSections; heading: string }> = [
    { key: 'problem', heading: '# 问题与影响' },
    { key: 'rootCause', heading: '# 根因' },
    { key: 'solution', heading: '# 当前修复方案' },
    { key: 'humanJudgment', heading: '# 需人工判断项' },
    { key: 'evidence', heading: '# 验证证据' },
    { key: 'history', heading: '# 审核记录' },
];

export function validateReviewData(file: string, bytes: Uint8Array): string[] {
    try {
        const filename = path.basename(file);
        if (filename !== 'review.md' && filename !== 'audit.md') {
            return ['仅支持 review.md 和 audit.md'];
        }
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const parent = path.dirname(file);
        const slug = path.basename(parent);
        if (filename === 'review.md') {
            const month = path.basename(path.dirname(parent));
            const parsed = parseReviewMarkdown(text);
            const errors = quickReviewInvariants({
                id: `${month}/${slug}`,
                month,
                slug,
                meta: parsed.meta,
            });
            for (const section of REQUIRED_REVIEW_SECTIONS) {
                if (!parsed.declaredSections.has(section.key)) {
                    errors.push(`review.md 缺少必填一级正文标题：${section.heading}`);
                }
            }
            if (!parsed.humanJudgmentDeclared) {
                errors.push('需人工判断项未填写');
            }
            return errors;
        }
        const { meta, body } = parseAuditMarkdown(text);
        return auditInvariantErrors(meta, slug, body);
    } catch (error) {
        return [error instanceof Error ? error.message : String(error)];
    }
}
