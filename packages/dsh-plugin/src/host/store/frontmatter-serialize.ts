/**
 * review.md Frontmatter 序列化层（schema_version: 1，严格键序且往返保留未知扩展键）。
 */

import type { ApprovalInfo, ReviewFrontmatter } from '@dsh-review/protocol';
import { normalizeReviewTags } from './frontmatter-parse.js';
import { dump } from './yaml.js';

function serializeApproval(approval: ApprovalInfo): Record<string, unknown> {
    const mode = approval.mode ?? 'human';
    return {
        mode,
        approved_by: approval.approvedBy,
        approved_at: approval.approvedAt,
        record_revision: approval.recordRevision,
        option_id: approval.optionId,
        patch_id: approval.patchId,
        patch_sha256: approval.patchSha256,
        repair_attempt_id: approval.repairAttemptId,
        base_revision: approval.baseRevision,
        gate_checks: approval.gateChecks,
        gate_results: approval.gateResults.map((result) => ({
            command: result.command,
            exit_code: result.exitCode,
            duration_ms: result.durationMs,
            ...(result.extra ?? {}),
        })),
        confirmed_decisions: approval.confirmedDecisions,
        waived_decisions: approval.waivedDecisions.map((waived) => ({
            id: waived.id,
            reason: waived.reason,
            ...(waived.extra ?? {}),
        })),
        ...(approval.auditId !== undefined ? { audit_id: approval.auditId } : {}),
        ...(approval.confidence !== undefined ? { confidence: approval.confidence } : {}),
        ...(approval.minConfidence !== undefined ? { min_confidence: approval.minConfidence } : {}),
        ...(approval.autoFixReason !== undefined
            ? { auto_fix_reason: approval.autoFixReason }
            : {}),
        ...(approval.extra ?? {}),
    };
}

export function serializeReviewMarkdown(meta: ReviewFrontmatter, body: string): string {
    const ordered: Record<string, unknown> = {
        schema_version: 1,
        finding_id: meta.findingId,
        title: meta.title,
        module: meta.module,
        audit_type: meta.auditType,
        issue_kind: meta.issueKind,
        depends_on: meta.dependsOn,
        priority: meta.priority,
        base_revision: meta.baseRevision,
        created_at: meta.createdAt,
        updated_at: meta.updatedAt,
        owner: meta.owner,
        tags: normalizeReviewTags(meta.tags),
        ticket: meta.ticket,
        status: meta.status,
        pause:
            meta.pause === null
                ? null
                : {
                      actor: meta.pause.actor,
                      at: meta.pause.at,
                      reason: meta.pause.reason,
                      ...(meta.pause.reviewAfter !== undefined
                          ? { review_after: meta.pause.reviewAfter }
                          : {}),
                      ...(meta.pause.reviewWhen !== undefined
                          ? { review_when: meta.pause.reviewWhen }
                          : {}),
                      ...(meta.pause.extra ?? {}),
                  },
        verification: meta.verification,
        resolution: meta.resolution,
        target_files: meta.targetFiles,
        record_revision: meta.recordRevision,
        patches: meta.patches.map((entry) => ({
            id: entry.id,
            patch: entry.patch,
            option_id: entry.optionId,
            base_revision: entry.baseRevision,
            author: entry.author,
            sha256: entry.sha256,
            ...(entry.svnApprovalSource
                ? {
                      svn_approval_source: {
                          uuid: entry.svnApprovalSource.uuid,
                          relative_url: entry.svnApprovalSource.relativeUrl,
                          ...(entry.svnApprovalSource.extra ?? {}),
                      },
                  }
                : {}),
            ...(entry.extra ?? {}),
        })),
        options: meta.options.map((option) => ({
            id: option.id,
            title: option.title,
            tradeoff: option.tradeoff,
            confidence: option.confidence,
            current_patch: option.currentPatch,
            gate_checks: option.gateChecks,
            ...(option.extra ?? {}),
        })),
        observations: meta.observations.map((obs) => ({
            audit_id: obs.auditId,
            base_revision: obs.baseRevision,
            at: obs.at,
            verdict: obs.verdict,
            reason: obs.reason,
            evidence: obs.evidence.map((ev) => ({
                path: ev.path,
                line: ev.line,
                excerpt: ev.excerpt,
                reason: ev.reason,
                ...(ev.extra ?? {}),
            })),
            ...(obs.extra ?? {}),
        })),
        decisions: meta.decisions.map((decision) => ({
            action: decision.action,
            actor: decision.actor,
            at: decision.at,
            reason: decision.reason,
            ...(decision.reviewAfter !== undefined ? { review_after: decision.reviewAfter } : {}),
            ...(decision.reviewWhen !== undefined ? { review_when: decision.reviewWhen } : {}),
            ...(decision.category !== undefined ? { category: decision.category } : {}),
            ...(decision.relatedSymbols !== undefined
                ? { related_symbols: decision.relatedSymbols }
                : {}),
            ...(decision.extra ?? {}),
        })),
        repair_attempts: meta.repairAttempts.map((attempt) => ({
            id: attempt.id,
            trigger: attempt.trigger ?? 'approval',
            option_id: attempt.optionId,
            patch_id: attempt.patchId,
            base_revision: attempt.baseRevision,
            actor: attempt.actor,
            at: attempt.at,
            apply_mode: attempt.applyMode,
            result: attempt.result,
            restored: attempt.restored,
            evidence: attempt.evidence,
            ...(attempt.extra ?? {}),
        })),
        comments: meta.comments.map((comment) => ({
            id: comment.id,
            revision: comment.revision,
            ...(comment.optionId !== undefined ? { option_id: comment.optionId } : {}),
            ...(comment.patchId !== undefined ? { patch_id: comment.patchId } : {}),
            file: comment.file,
            line: comment.line,
            ...(comment.side !== undefined ? { side: comment.side } : {}),
            author: comment.author,
            content: comment.content,
            status: comment.status,
            ...(comment.createdAt !== undefined ? { created_at: comment.createdAt } : {}),
            ...(comment.anchor
                ? {
                      anchor: {
                          snippet: comment.anchor.snippet,
                          ...(comment.anchor.before !== undefined
                              ? { before: comment.anchor.before }
                              : {}),
                          ...(comment.anchor.after !== undefined
                              ? { after: comment.anchor.after }
                              : {}),
                          ...(comment.anchor.extra ?? {}),
                      },
                  }
                : {}),
            ...(comment.extra ?? {}),
        })),
        human_decisions: meta.humanDecisions.map((item) => ({
            id: item.id,
            question: item.question,
            ...(item.note !== undefined ? { note: item.note } : {}),
            ...(item.extra ?? {}),
        })),
        approval: meta.approval === null ? null : serializeApproval(meta.approval),
        approval_history: meta.approvalHistory.map(serializeApproval),
        rejection:
            meta.rejection === null
                ? null
                : {
                      rejected_by: meta.rejection.rejectedBy,
                      rejected_at: meta.rejection.rejectedAt,
                      reason: meta.rejection.reason,
                      ...(meta.rejection.category !== undefined
                          ? { category: meta.rejection.category }
                          : {}),
                      ...(meta.rejection.relatedSymbols !== undefined
                          ? { related_symbols: meta.rejection.relatedSymbols }
                          : {}),
                      ...(meta.rejection.extra ?? {}),
                  },
        commit_message: meta.commitMessage,
        ...(meta.extra ?? {}),
    };

    const yamlText = dump(ordered, {
        lineWidth: -1,
        noRefs: true,
        sortKeys: false,
    });
    const normalizedBody = body.replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\s*$/, '');
    return `---\n${yamlText}---\n\n${normalizedBody}\n`;
}
