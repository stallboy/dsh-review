import { useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
    blockingUnresolvedCommentsForOption,
    evaluateHumanDecisions,
    type RepairOption,
} from '@dsh-review/protocol';
import {
    command,
    detail,
    encodePathSegment,
    listReviewUsers,
    request,
    type CandidateView,
    type CommandRecord,
    type ProjectView,
} from '../../api.js';
import { UserContext } from '../../components/Common.js';
import type { Anchor } from '../../Diff.js';

export type CandidateTab = 'overview' | 'diff' | 'comments' | 'history';

export interface CommentSubmission {
    commandId: string;
    draftKey: string;
    text: string;
    anchor: Anchor | null;
    version: string;
}

function computeCandidatePermissionsAndDerived(params: {
    projectWritable: boolean | undefined;
    owner: boolean;
    value: CandidateView | undefined;
    selectedOption: RepairOption | undefined;
    gateChecks: readonly string[];
    comment: string;
    anchor: Anchor | null;
    draftVersion: string;
    confirmed: readonly string[];
    waived: Readonly<Record<string, string>>;
    decisionVersion: string;
    approveOpen: boolean;
    approvalVersion: string;
    approvalTarget: string;
    version: string;
    runPending: boolean;
    submitted: boolean;
    statusError: unknown;
    submittedCommandState: string | undefined;
    acknowledgeUnresolvedComments: boolean;
}) {
    const {
        projectWritable,
        owner,
        value,
        selectedOption,
        gateChecks,
        comment,
        anchor,
        draftVersion,
        confirmed,
        waived,
        decisionVersion,
        approveOpen,
        approvalVersion,
        approvalTarget,
        version,
        runPending,
        submitted,
        statusError,
        submittedCommandState,
        acknowledgeUnresolvedComments,
    } = params;
    const meta = value?.candidate.meta;

    const hasDraft = Boolean(comment || anchor);
    const hasDecisionInput =
        confirmed.length > 0 || Object.values(waived).some((entry) => entry.length > 0);

    // AC-LOCK-01：草稿、人工判断勾选/放弃理由或已展开审批面板任一绑定旧版本时，锁定写入并展示页面级过期横幅。
    const draftStale = Boolean(hasDraft && draftVersion && version && draftVersion !== version);
    const decisionStale = Boolean(
        hasDecisionInput && decisionVersion && version && decisionVersion !== version,
    );
    const approvalStale = Boolean(
        approveOpen && approvalVersion && approvalTarget && approvalVersion !== approvalTarget,
    );
    const pageStale = draftStale || decisionStale || approvalStale;

    const writable = Boolean(
        projectWritable && owner && !value?.candidate.parseError && !runPending && !pageStale,
    );
    const commentable = Boolean(meta && meta.status === 'open');
    const commentSubmissionInFlight = Boolean(
        submitted &&
            !statusError &&
            submittedCommandState !== 'completed' &&
            submittedCommandState !== 'recovery_required',
    );
    const canSubmitComment = Boolean(
        projectWritable &&
            !value?.candidate.parseError &&
            !runPending &&
            !pageStale &&
            commentable &&
            !commentSubmissionInFlight,
    );
    const canApproveOption = Boolean(
        meta &&
            meta.status === 'open' &&
            !meta.pause &&
            selectedOption &&
            value?.selection &&
            !value.selectedPatchBanned &&
            gateChecks.length > 0,
    );

    const decisions = meta?.humanDecisions ?? [];
    const decisionCoverage = evaluateHumanDecisions(decisions, [...confirmed], { ...waived });
    const blockingComments =
        meta && selectedOption ? blockingUnresolvedCommentsForOption(meta, selectedOption.id) : [];

    const canApprove =
        approvalVersion === approvalTarget &&
        canApproveOption &&
        writable &&
        !pageStale &&
        Boolean(value?.candidate.humanJudgmentDeclared) &&
        !value?.validation.length &&
        decisionCoverage.allCovered &&
        (blockingComments.length === 0 || acknowledgeUnresolvedComments);

    const repairAttempts = meta?.repairAttempts ?? [];
    const hasRelevantUnresolvedComments = Boolean(
        selectedOption &&
            meta?.comments.some(
                (item) =>
                    item.status !== 'resolved' &&
                    (!item.optionId || item.optionId === selectedOption.id),
            ),
    );

    return {
        hasDraft,
        draftStale,
        decisionStale,
        approvalStale,
        pageStale,
        writable,
        commentable,
        canSubmitComment,
        canApproveOption,
        decisions,
        decisionCoverage,
        blockingComments,
        canApprove,
        repairAttempts,
        hasRelevantUnresolvedComments,
    };
}

function useCandidateCoreQueries(
    projectId: string,
    id: string,
    optionId: string,
    patchId: string,
    optionQuery: Record<string, string>,
) {
    const project = useQuery({
        queryKey: ['project', projectId],
        queryFn: ({ signal }) =>
            request<ProjectView>(
                `/projects/${encodePathSegment(projectId)}`,
                'GET',
                undefined,
                signal,
            ),
        refetchInterval: 4000,
    });

    const candidate = useQuery({
        queryKey: ['candidate', projectId, id, optionId, patchId, project.data?.vcsSnapshot],
        queryFn: ({ signal }) =>
            detail<CandidateView>(projectId, 'candidate', { id, ...optionQuery }, signal),
        placeholderData: (previousData, previousQuery) => {
            const prevKey = previousQuery?.queryKey;
            if (
                Array.isArray(prevKey) &&
                prevKey[0] === 'candidate' &&
                prevKey[1] === projectId &&
                prevKey[2] === id &&
                prevKey[3] === optionId &&
                prevKey[4] === patchId
            ) {
                return previousData;
            }
            return undefined;
        },
        enabled: Boolean(project.data?.vcsSnapshot),
    });

    const usersQuery = useQuery({
        queryKey: ['review-users'],
        queryFn: ({ signal }) => listReviewUsers(signal),
        staleTime: 30_000,
    });

    return { project, candidate, usersQuery };
}

function useCandidateSecondaryQueries(params: {
    projectId: string;
    id: string;
    optionId: string;
    patchId: string;
    optionQuery: Record<string, string>;
    vcsSnapshot: string | null | undefined;
    tab: CandidateTab;
    diffFrom: string;
    hasValue: boolean;
    inspectedPatch: { id: number; name: string } | null;
    submitted: string;
}) {
    const {
        projectId,
        id,
        optionId,
        patchId,
        optionQuery,
        vcsSnapshot,
        tab,
        diffFrom,
        hasValue,
        inspectedPatch,
        submitted,
    } = params;

    const status = useQuery({
        queryKey: ['submitted-comment', submitted],
        queryFn: ({ signal }) =>
            request<{ command: CommandRecord }>(
                `/commands/${encodePathSegment(submitted)}`,
                'GET',
                undefined,
                signal,
            ),
        enabled: Boolean(submitted),
        refetchInterval: (query) => {
            const state = query.state.data?.command.state;
            return state === 'completed' || state === 'recovery_required' ? false : 2000;
        },
    });

    const comparison = useQuery({
        queryKey: ['comparison', projectId, id, optionId, patchId, vcsSnapshot, diffFrom],
        queryFn: ({ signal }) =>
            detail<{ unifiedDiff: string; notes?: string[] }>(
                projectId,
                'diff',
                { id, from: diffFrom, ...optionQuery },
                signal,
            ),
        enabled: tab === 'diff' && diffFrom !== '0' && hasValue,
    });

    const patchLedgerQuery = useQuery({
        queryKey: ['patch-ledger', projectId, id, inspectedPatch?.name, vcsSnapshot],
        queryFn: ({ signal }) =>
            detail<{ name?: string; text?: string }>(
                projectId,
                'patch',
                { id, name: inspectedPatch?.name ?? '' },
                signal,
            ),
        enabled: tab === 'history' && inspectedPatch !== null && Boolean(vcsSnapshot),
    });

    return { status, comparison, patchLedgerQuery };
}

function buildCandidateWorkflowHandlers(params: {
    draftStale: boolean;
    decisionStale: boolean;
    approvalStale: boolean;
    pageStale: boolean;
    canSubmitComment: boolean;
    comment: string;
    anchor: Anchor | null;
    draftVersion: string;
    version: string;
    decisionVersion: string;
    confirmed: string[];
    waived: Record<string, string>;
    approveOpen: boolean;
    approvalTarget: string;
    selection: CandidateView['selection'];
    saveDraft: (text: string, position: Anchor | null, stamp: string) => void;
    setTab: (next: CandidateTab) => void;
    setConfirmed: (next: string[]) => void;
    setWaived: (next: Record<string, string>) => void;
    setDecisionVersion: (next: string) => void;
    setApproveOpen: (next: boolean) => void;
    setAcknowledgeUnresolvedComments: (next: boolean) => void;
    setApprovalVersion: (next: string) => void;
    setSubmission: (next: CommentSubmission | null) => void;
    refetchProject: (() => unknown) | undefined;
    refetchCandidate: (() => unknown) | undefined;
    mutate: (vars: { operation: string; payload?: Record<string, unknown> }) => void;
}) {
    const {
        draftStale,
        decisionStale,
        approvalStale,
        pageStale,
        canSubmitComment,
        comment,
        anchor,
        draftVersion,
        version,
        decisionVersion,
        confirmed,
        waived,
        approveOpen,
        approvalTarget,
        selection,
        saveDraft,
        setTab,
        setConfirmed,
        setWaived,
        setDecisionVersion,
        setApproveOpen,
        setAcknowledgeUnresolvedComments,
        setApprovalVersion,
        setSubmission,
        refetchProject,
        refetchCandidate,
        mutate,
    } = params;

    const reloadAndRebind = () => {
        if (draftStale) saveDraft('', null, '');
        setConfirmed([]);
        setWaived({});
        setDecisionVersion('');
        setApproveOpen(false);
        setAcknowledgeUnresolvedComments(false);
        setApprovalVersion('');
        setSubmission(null);
        void refetchProject?.();
        void refetchCandidate?.();
    };

    const applyToCurrentVersion = () => {
        if (draftStale) saveDraft(comment, null, version);
        if (decisionStale) setDecisionVersion(version);
        if (approvalStale) {
            setApprovalVersion(approvalTarget);
            setAcknowledgeUnresolvedComments(false);
        }
    };

    const submitComment = (event: FormEvent) => {
        event.preventDefault();
        if (!canSubmitComment || !comment.trim()) return;
        mutate({
            operation: 'comments',
            payload: {
                content: comment,
                ...(anchor ? { ...anchor, ...(selection ?? {}) } : {}),
            },
        });
    };

    // AC-LOCK-01：过期锁定期间禁止通过点击代码行篡改草稿版本绕过写锁；正常态沿用既有 draftVersion。
    const selectDiffLine = (selectedLine: Anchor) => {
        if (pageStale) return;
        saveDraft(comment, selectedLine, draftVersion || version);
        setTab('comments');
    };

    const toggleDecisionConfirmed = (itemId: string, checked: boolean) => {
        if (pageStale) return;
        const baseConfirmed = decisionVersion === version ? confirmed : [];
        const baseWaived = decisionVersion === version ? waived : {};
        const nextConfirmed = checked
            ? [...new Set([...baseConfirmed, itemId])]
            : baseConfirmed.filter((x) => x !== itemId);
        // 勾选确认时同步清理同项 waived 理由，防止取消勾选时旧放弃理由复活。
        const nextWaived = checked
            ? Object.fromEntries(Object.entries(baseWaived).filter(([k]) => k !== itemId))
            : baseWaived;
        setConfirmed(nextConfirmed);
        setWaived(nextWaived);
        const hasWaive = Object.values(nextWaived).some((entry) => entry.length > 0);
        setDecisionVersion(nextConfirmed.length > 0 || hasWaive ? version : '');
    };

    const updateDecisionWaived = (itemId: string, textValue: string) => {
        if (pageStale) return;
        const baseWaived = decisionVersion === version ? waived : {};
        const baseConfirmed = decisionVersion === version ? confirmed : [];
        const nextWaived = { ...baseWaived, [itemId]: textValue };
        setWaived(nextWaived);
        const hasWaive = Object.values(nextWaived).some((entry) => entry.length > 0);
        setDecisionVersion(baseConfirmed.length > 0 || hasWaive ? version : '');
    };

    const toggleApprovePanel = () => {
        if (approveOpen) {
            setApproveOpen(false);
            setAcknowledgeUnresolvedComments(false);
        } else {
            setApprovalVersion(approvalTarget);
            setAcknowledgeUnresolvedComments(false);
            setApproveOpen(true);
        }
    };

    const closeApprovePanel = () => {
        setApproveOpen(false);
        setAcknowledgeUnresolvedComments(false);
    };

    return {
        reloadAndRebind,
        applyToCurrentVersion,
        submitComment,
        selectDiffLine,
        toggleDecisionConfirmed,
        updateDecisionWaived,
        toggleApprovePanel,
        closeApprovePanel,
    };
}

export function useCandidateWorkflow() {
    const { projectId = '', '*': id = '' } = useParams();
    const user = useContext(UserContext);
    const client = useQueryClient();
    const navigate = useNavigate();
    const [selectionParams] = useSearchParams();
    const optionId = selectionParams.get('optionId') ?? '';
    const patchId = selectionParams.get('patchId') ?? '';
    const optionQuery: Record<string, string> = optionId
        ? { optionId, ...(patchId ? { patchId } : {}) }
        : {};

    const { project, candidate, usersQuery } = useCandidateCoreQueries(
        projectId,
        id,
        optionId,
        patchId,
        optionQuery,
    );

    const [assignTarget, setAssignTarget] = useState('');
    const [tab, setTab] = useState<CandidateTab>('overview');
    const [comment, setComment] = useState('');
    const [anchor, setAnchor] = useState<Anchor | null>(null);
    const [confirmed, setConfirmed] = useState<string[]>([]);
    const [waived, setWaived] = useState<Record<string, string>>({});
    const [approveOpen, setApproveOpen] = useState(false);
    const [acknowledgeUnresolvedComments, setAcknowledgeUnresolvedComments] = useState(false);
    const [commitDetail, setCommitDetail] = useState<'simple' | 'detailed'>('detailed');
    const [diffFrom, setDiffFrom] = useState('0');
    const [draftVersion, setDraftVersion] = useState('');
    const [decisionVersion, setDecisionVersion] = useState('');
    const [approvalVersion, setApprovalVersion] = useState('');
    const [inspectedPatch, setInspectedPatch] = useState<{ id: number; name: string } | null>(null);
    const [submission, setSubmission] = useState<CommentSubmission | null>(null);
    const [diffFolding, setDiffFolding] = useState<{
        scope: string;
        revision?: number;
        files: string[];
    }>({ scope: '', files: [] });

    const draftKey = `review-draft:${user.userId}:${projectId}:${id}`;
    const submitted = submission?.commandId ?? '';
    const activeView = useRef<string | null>(draftKey);
    useEffect(() => {
        activeView.current = draftKey;
        return () => {
            activeView.current = null;
        };
    }, [draftKey]);

    // 切换项目、候选或方案时彻底重置局部视图状态，防止跨项目串态。
    const candidateScopeKey = `${projectId}:${id}:${optionId}`;
    useEffect(() => {
        if (!candidateScopeKey) return;
        setDiffFrom('0');
        setInspectedPatch(null);
        setApproveOpen(false);
        setAcknowledgeUnresolvedComments(false);
        setAssignTarget('');
    }, [candidateScopeKey]);

    const value = candidate.data;
    const meta = value?.candidate.meta;
    const owner = meta?.owner === user.reviewIdentity;
    const assignableUsers = (usersQuery.data?.users ?? [])
        .map((item) => item.reviewIdentity)
        .filter((identity) => identity !== meta?.owner);
    const effectiveAssignTarget = assignableUsers.includes(assignTarget)
        ? assignTarget
        : (assignableUsers[0] ?? '');

    // 问题级并发守卫仅绑定 (recordRevision, owner, updatedAt)，与当前预览的方案/补丁解耦。
    const version = meta ? `${meta.recordRevision}/${meta.owner}/${meta.updatedAt}` : '';
    const finding = value?.finding;
    const selectedOption =
        value?.selectedOption ??
        (value?.selection
            ? meta?.options.find((opt) => opt.id === value.selection?.optionId)
            : meta?.options[0]);
    const gateChecks = selectedOption?.gateChecks ?? [];
    const approvalTarget = JSON.stringify([projectId, id, version, value?.selection]);
    const currentPatchId = value?.selection?.patchId ?? selectedOption?.currentPatch ?? 0;
    const previousPatches =
        meta?.patches.filter(
            (patch) =>
                patch.id < currentPatchId &&
                (!selectedOption || patch.optionId === selectedOption.id),
        ) ?? [];
    const diffScope = JSON.stringify([
        projectId,
        id,
        diffFrom,
        ...(value?.selection ? [value.selection.optionId, value.selection.patchId] : []),
    ]);

    // AC-CENTRAL-11：同范围同版本刷新（含短暂空响应）保留文件折叠态，切换范围、版本或候选后重置。
    useEffect(() => {
        if (!value) {
            const prefix = `${JSON.stringify([projectId, id]).slice(0, -1)},`;
            setDiffFolding((current) =>
                current.scope.startsWith(prefix) ? current : { scope: '', files: [] },
            );
            return;
        }
        setDiffFolding((current) =>
            current.scope === diffScope &&
            (meta?.recordRevision === undefined || current.revision === meta.recordRevision)
                ? current
                : { scope: diffScope, revision: meta?.recordRevision, files: [] },
        );
    }, [diffScope, meta?.recordRevision, value, projectId, id]);

    useEffect(() => {
        try {
            const saved = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
            setComment(saved?.text ?? '');
            setAnchor(saved?.anchor ?? null);
            setDraftVersion(saved?.version ?? '');
        } catch {
            setComment('');
            setAnchor(null);
            setDraftVersion('');
        }
        setConfirmed([]);
        setWaived({});
        setDecisionVersion('');
        setApproveOpen(false);
        setAcknowledgeUnresolvedComments(false);
        setApprovalVersion('');
        setSubmission(null);
    }, [draftKey]);

    const saveDraft = useCallback(
        (text: string, position: Anchor | null, stamp: string) => {
            setComment(text);
            setAnchor(position);
            setDraftVersion(stamp);
            try {
                if (text || position) {
                    sessionStorage.setItem(
                        draftKey,
                        JSON.stringify({ text, anchor: position, version: stamp }),
                    );
                } else {
                    sessionStorage.removeItem(draftKey);
                }
            } catch {
                // sessionStorage 不可用或配额满时忽略持久化失败，保留内存草稿。
            }
        },
        [draftKey],
    );

    const { status, comparison, patchLedgerQuery } = useCandidateSecondaryQueries({
        projectId,
        id,
        optionId,
        patchId,
        optionQuery,
        vcsSnapshot: project.data?.vcsSnapshot,
        tab,
        diffFrom,
        hasValue: Boolean(value),
        inspectedPatch,
        submitted,
    });

    const submittedCommandState = status.data?.command.state;
    const submittedOutcomeStatus = status.data?.command.result?.outcome.status;
    useEffect(() => {
        if (
            !submission ||
            submission.draftKey !== draftKey ||
            submittedCommandState !== 'completed' ||
            submittedOutcomeStatus !== 'COMMITTED'
        ) {
            return;
        }
        if (
            comment === submission.text &&
            draftVersion === submission.version &&
            JSON.stringify(anchor) === JSON.stringify(submission.anchor)
        ) {
            saveDraft('', null, '');
        }
        void client.invalidateQueries({ queryKey: ['project', projectId] });
    }, [
        anchor,
        client,
        comment,
        draftKey,
        draftVersion,
        projectId,
        saveDraft,
        submission,
        submittedCommandState,
        submittedOutcomeStatus,
    ]);

    const guard = meta
        ? {
              expectedRevision: meta.recordRevision,
              expectedOwner: meta.owner,
              expectedUpdatedAt: meta.updatedAt,
          }
        : undefined;

    const run = useMutation({
        mutationFn: ({
            operation,
            payload,
        }: {
            operation: string;
            payload?: Record<string, unknown>;
        }) =>
            command(
                projectId,
                operation,
                {
                    id,
                    ...(['approve', 'ai-fix', 'rebase'].includes(operation)
                        ? (value?.selection ?? {})
                        : {}),
                    ...payload,
                },
                guard,
            ),
        onMutate: () => ({
            draftKey,
            text: comment,
            anchor: structuredClone(anchor),
            version: draftVersion,
            projectId,
        }),
        onSuccess: (result, _variables, origin) => {
            void client.invalidateQueries({ queryKey: ['tasks'] });
            if (!origin || activeView.current !== origin.draftKey) return;
            if (result.command.operation === 'comments') {
                setSubmission({ commandId: result.command.commandId, ...origin });
            } else {
                navigate(`/tasks?projectId=${encodePathSegment(origin.projectId)}`);
            }
        },
    });

    const {
        hasDraft,
        draftStale,
        decisionStale,
        approvalStale,
        pageStale,
        writable,
        commentable,
        canSubmitComment,
        canApproveOption,
        decisions,
        decisionCoverage,
        blockingComments,
        canApprove,
        repairAttempts,
        hasRelevantUnresolvedComments,
    } = computeCandidatePermissionsAndDerived({
        projectWritable: project.data?.writable,
        owner,
        value,
        selectedOption,
        gateChecks,
        comment,
        anchor,
        draftVersion,
        confirmed,
        waived,
        decisionVersion,
        approveOpen,
        approvalVersion,
        approvalTarget,
        version,
        runPending: Boolean(run.isPending),
        submitted: Boolean(submitted),
        statusError: status.error,
        submittedCommandState,
        acknowledgeUnresolvedComments,
    });

    const handlers = buildCandidateWorkflowHandlers({
        draftStale,
        decisionStale,
        approvalStale,
        pageStale,
        canSubmitComment,
        comment,
        anchor,
        draftVersion,
        version,
        decisionVersion,
        confirmed,
        waived,
        approveOpen,
        approvalTarget,
        selection: value?.selection,
        saveDraft,
        setTab,
        setConfirmed,
        setWaived,
        setDecisionVersion,
        setApproveOpen,
        setAcknowledgeUnresolvedComments,
        setApprovalVersion,
        setSubmission,
        refetchProject: project.refetch,
        refetchCandidate: candidate.refetch,
        mutate: (vars) => run.mutate(vars),
    });

    return {
        projectId,
        id,
        user,
        project,
        candidate,
        value,
        meta,
        finding,
        owner,
        assignableUsers,
        effectiveAssignTarget,
        setAssignTarget,
        tab,
        setTab,
        comment,
        anchor,
        draftVersion,
        version,
        saveDraft,
        confirmed,
        waived,
        approveOpen,
        acknowledgeUnresolvedComments,
        setAcknowledgeUnresolvedComments,
        commitDetail,
        setCommitDetail,
        diffFrom,
        setDiffFrom,
        inspectedPatch,
        setInspectedPatch,
        diffFolding,
        setDiffFolding,
        diffScope,
        selectedOption,
        gateChecks,
        currentPatchId,
        previousPatches,
        submitted,
        status,
        run,
        hasDraft,
        pageStale,
        writable,
        commentable,
        canSubmitComment,
        canApproveOption,
        canApprove,
        decisions,
        decisionCoverage,
        blockingComments,
        comparison,
        patchLedgerQuery,
        repairAttempts,
        hasRelevantUnresolvedComments,
        ...handlers,
    };
}
