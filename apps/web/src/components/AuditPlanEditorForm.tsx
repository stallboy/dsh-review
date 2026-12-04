import {
    normalizeAuditMode,
    type AuditMode,
    type AuditPlanSettings,
    type AuditRecurrence,
} from '@dsh-review/protocol';
import s from '../styles/Common.module.css';
import sched from '../styles/Schedule.module.css';
import { ErrorBox } from './Common.js';
import { AuditModeSelect } from './SharedControls.js';

export const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
export const BROWSER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const TIME_ZONES = [
    ...new Set(['UTC', BROWSER_TIME_ZONE, ...(Intl.supportedValuesOf?.('timeZone') ?? [])]),
].sort();

function auditModeLabel(mode?: AuditMode): string {
    return normalizeAuditMode(mode) === 'deep' ? '重度模式' : '经济模式';
}

export function describePlan({
    startTime,
    timeZone,
    recurrence,
    auditMode,
    autoFix,
    reviewIdentity,
}: AuditPlanSettings): string {
    const when =
        recurrence.kind === 'daily'
            ? '每天'
            : recurrence.kind === 'weekly'
              ? recurrence.weekdays.map((day) => WEEKDAYS[day - 1]).join('、') || '请选择星期'
              : `从 ${recurrence.startDate || '起始日期'} 起，每隔 ${recurrence.days || 'N'} 天`;
    const ownerSuffix = reviewIdentity ? ` · 归属 ${reviewIdentity}` : '';
    const autoFixSuffix = autoFix ? ' · 允许 AI 自动修复' : '';
    return `${when} ${startTime}（${timeZone}）· ${auditModeLabel(auditMode)}${autoFixSuffix}${ownerSuffix}`;
}

export function AuditPlanEditorForm({
    isEdit,
    draft,
    reviewUsers,
    defaultReviewIdentity,
    supportsAuditAutoFix,
    busy,
    error,
    onChange,
    onSubmit,
    onCancel,
}: {
    isEdit: boolean;
    draft: AuditPlanSettings;
    reviewUsers: readonly string[];
    defaultReviewIdentity: string;
    supportsAuditAutoFix?: boolean;
    busy: boolean;
    error: unknown;
    onChange: (patch: Partial<AuditPlanSettings>) => void;
    onSubmit: () => void;
    onCancel: () => void;
}) {
    const selectFrequency = (kind: AuditRecurrence['kind']) => {
        let timeZone = draft.timeZone.trim();
        try {
            new Intl.DateTimeFormat('sv-SE', { timeZone });
        } catch {
            timeZone = BROWSER_TIME_ZONE;
        }
        const today = new Intl.DateTimeFormat('sv-SE', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        });
        const recurrence: AuditRecurrence =
            kind === 'daily'
                ? { kind }
                : kind === 'weekly'
                  ? { kind, weekdays: [] }
                  : { kind, days: 3, startDate: today.format(new Date()) };
        onChange({ recurrence });
    };

    return (
        <form
            className={`${s.form} ${sched.scheduleEditor}`}
            onSubmit={(event) => {
                event.preventDefault();
                if (!busy) onSubmit();
            }}
        >
            <h3>{isEdit ? '编辑计划' : '新增定时计划'}</h3>
            <fieldset className={sched.scheduleEditorFields} disabled={busy}>
                <div className={sched.scheduleFields}>
                    <label>
                        计划名称
                        <input
                            required
                            autoFocus
                            maxLength={80}
                            value={draft.name}
                            onChange={(event) => onChange({ name: event.target.value })}
                            placeholder="例如 每周权限检查"
                        />
                    </label>
                    <label>
                        执行频率
                        <select
                            value={draft.recurrence.kind}
                            onChange={(event) =>
                                selectFrequency(event.target.value as AuditRecurrence['kind'])
                            }
                        >
                            <option value="daily">每天</option>
                            <option value="weekly">每周</option>
                            <option value="interval">每隔 N 天</option>
                        </select>
                    </label>
                </div>
                {draft.recurrence.kind === 'weekly' && (
                    <fieldset className={sched.scheduleWeekdays}>
                        <legend>星期</legend>
                        <div className={s.actions}>
                            {WEEKDAYS.map((day, index) => {
                                const dayNumber = index + 1;
                                const selected =
                                    draft.recurrence.kind === 'weekly'
                                        ? draft.recurrence.weekdays
                                        : [];
                                return (
                                    <button
                                        key={day}
                                        type="button"
                                        aria-pressed={selected.includes(dayNumber)}
                                        onClick={() =>
                                            onChange({
                                                recurrence: {
                                                    kind: 'weekly',
                                                    weekdays: selected.includes(dayNumber)
                                                        ? selected.filter((v) => v !== dayNumber)
                                                        : [...selected, dayNumber].sort(
                                                              (a, b) => a - b,
                                                          ),
                                                },
                                            })
                                        }
                                    >
                                        {day}
                                    </button>
                                );
                            })}
                        </div>
                        <div className={s.actions}>
                            <button
                                type="button"
                                className={s.textButton}
                                onClick={() =>
                                    onChange({
                                        recurrence: { kind: 'weekly', weekdays: [1, 2, 3, 4, 5] },
                                    })
                                }
                            >
                                选工作日
                            </button>
                            <button
                                type="button"
                                className={s.textButton}
                                onClick={() =>
                                    onChange({
                                        recurrence: { kind: 'weekly', weekdays: [6, 7] },
                                    })
                                }
                            >
                                选周末
                            </button>
                        </div>
                    </fieldset>
                )}
                {draft.recurrence.kind === 'interval' && (
                    <div className={sched.scheduleFields}>
                        <label>
                            间隔天数
                            <input
                                type="number"
                                min={2}
                                max={365}
                                required
                                value={draft.recurrence.days || ''}
                                onChange={(event) =>
                                    onChange({
                                        recurrence: {
                                            kind: 'interval',
                                            days: event.target.valueAsNumber,
                                            startDate:
                                                draft.recurrence.kind === 'interval'
                                                    ? draft.recurrence.startDate
                                                    : '',
                                        },
                                    })
                                }
                            />
                        </label>
                        <label>
                            起始日期
                            <input
                                type="date"
                                required
                                value={draft.recurrence.startDate}
                                onChange={(event) =>
                                    onChange({
                                        recurrence: {
                                            kind: 'interval',
                                            startDate: event.target.value,
                                            days:
                                                draft.recurrence.kind === 'interval'
                                                    ? draft.recurrence.days
                                                    : 3,
                                        },
                                    })
                                }
                            />
                        </label>
                    </div>
                )}
                <div className={sched.scheduleFields}>
                    <label>
                        开始时间
                        <input
                            type="time"
                            required
                            value={draft.startTime}
                            onChange={(event) => onChange({ startTime: event.target.value })}
                        />
                    </label>
                    <label>
                        时区
                        <input
                            list="audit-plan-zones"
                            required
                            value={draft.timeZone}
                            spellCheck={false}
                            onChange={(event) => onChange({ timeZone: event.target.value })}
                        />
                        <datalist id="audit-plan-zones">
                            {TIME_ZONES.map((zone) => (
                                <option key={zone} value={zone} />
                            ))}
                        </datalist>
                    </label>
                </div>
                <AuditModeSelect
                    value={draft.auditMode}
                    onChange={(auditMode) => onChange({ auditMode })}
                />
                <label className={s.check}>
                    <input
                        type="checkbox"
                        checked={Boolean(draft.autoFix)}
                        onChange={(event) => onChange({ autoFix: event.target.checked })}
                    />
                    <span>
                        允许 AI 在审查完成后自动修复低级问题
                        {supportsAuditAutoFix === false && (
                            <small>
                                （当前执行节点暂不支持，开启后到期轮次将自动跳过直至节点升级）
                            </small>
                        )}
                    </span>
                </label>
                {reviewUsers.length > 1 && (
                    <label>
                        审查归属身份
                        <select
                            value={draft.reviewIdentity || defaultReviewIdentity}
                            onChange={(event) => onChange({ reviewIdentity: event.target.value })}
                        >
                            {reviewUsers.map((identity) => (
                                <option key={identity} value={identity}>
                                    {identity}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                <label>
                    审查要求
                    <textarea
                        maxLength={4000}
                        value={draft.note}
                        placeholder="可选。填写本轮全仓审查要额外关注的问题。"
                        onChange={(event) => onChange({ note: event.target.value })}
                    />
                </label>
                <label className={s.check}>
                    <input
                        type="checkbox"
                        checked={draft.enabled}
                        onChange={(event) => onChange({ enabled: event.target.checked })}
                    />
                    启用计划
                </label>
            </fieldset>
            <p className={sched.schedulePreview} aria-live="polite">
                {describePlan(draft)}
            </p>
            <ErrorBox error={error} />
            <div className={s.actions}>
                <button
                    type="submit"
                    className={s.primary}
                    disabled={
                        busy ||
                        !draft.name.trim() ||
                        !draft.timeZone.trim() ||
                        (draft.recurrence.kind === 'weekly' && !draft.recurrence.weekdays.length)
                    }
                >
                    {busy ? '正在保存…' : '保存计划'}
                </button>
                <button type="button" disabled={busy} onClick={onCancel}>
                    取消
                </button>
            </div>
        </form>
    );
}
