import type { PatchEntry, RepairOption, ReviewComment } from '@dsh-review/protocol';
import { Empty, ErrorBox, label, Panel } from '../../components/Common.js';
import { Diff, type Anchor } from '../../Diff.js';
import s from '../../styles/Common.module.css';
import diffStyles from '../../styles/Diff.module.css';

export function CandidateDiffTab({
    issueKind,
    selectedOption,
    selectionOptionId,
    currentPatchId,
    previousPatches,
    diffFrom,
    onDiffFromChange,
    patchText,
    comments,
    comparisonError,
    comparisonFetching,
    comparisonDiff,
    comparisonNotes,
    collapsedFiles,
    onCollapsedFilesChange,
    onSelectLine,
}: {
    issueKind: string;
    selectedOption?: RepairOption;
    selectionOptionId?: string;
    currentPatchId: number;
    previousPatches: readonly PatchEntry[];
    diffFrom: string;
    onDiffFromChange: (value: string) => void;
    patchText: string;
    comments: readonly ReviewComment[];
    comparisonError: unknown;
    comparisonFetching: boolean;
    comparisonDiff?: string;
    comparisonNotes?: readonly string[];
    collapsedFiles: readonly string[];
    onCollapsedFilesChange: (files: string[]) => void;
    onSelectLine: (anchor: Anchor) => void;
}) {
    return (
        <Panel
            title={
                selectedOption
                    ? `方案 ${selectedOption.id} · patch ${currentPatchId}`
                    : '无补丁方案'
            }
            extra={<small>点击代码行添加定位意见</small>}
        >
            {selectedOption ? (
                <>
                    <div className={s.form}>
                        <label>
                            比较范围
                            <select
                                value={diffFrom}
                                onChange={(event) => onDiffFromChange(event.target.value)}
                            >
                                <option value="0">当前完整补丁</option>
                                {previousPatches.map((patch) => (
                                    <option key={patch.id} value={String(patch.id)}>
                                        patch {patch.id} → patch {currentPatchId}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <ErrorBox error={comparisonError} />
                        {comparisonFetching && <small>正在读取版本差异…</small>}
                        {comparisonNotes?.map((note) => (
                            <small key={note}>{note}</small>
                        ))}
                    </div>
                    {diffFrom !== '0' && (
                        <p className={diffStyles.diffNote}>
                            增量比较可在当前版本右侧添加定位意见。
                        </p>
                    )}
                    <Diff
                        collapsedFiles={collapsedFiles}
                        onCollapsedFilesChange={onCollapsedFilesChange}
                        allowLeft={diffFrom === '0'}
                        comments={comments}
                        optionId={selectionOptionId}
                        text={diffFrom === '0' ? patchText : (comparisonDiff ?? '')}
                        onSelect={onSelectLine}
                    />
                </>
            ) : (
                <Empty>当前为纯文字方案（{label(issueKind)}），没有关联补丁。</Empty>
            )}
        </Panel>
    );
}
