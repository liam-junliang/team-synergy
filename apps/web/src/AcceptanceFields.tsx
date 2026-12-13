import { useId } from 'react';
import { t } from './i18n.ts';
import { nextCriterionId, prepareCriteria, type TaskContractDraft } from './taskContractDraft';

type Criteria = TaskContractDraft['acceptance'];

export function AcceptanceFields({ criteria, mode, onChange }: {
  criteria: Criteria;
  mode: 'edit' | 'requirement' | 'split';
  onChange: (criteria: Criteria) => void;
}) {
  const alertId = useId();
  const { duplicates, rows } = prepareCriteria(criteria, mode);
  const editRow = (index: number, change: Partial<Criteria[number]>) =>
    onChange(criteria.map((row, i) => i === index ? { ...row, ...change } : row));
  const strict = mode === 'edit';
  return <section className="@container min-w-0 space-y-2">
    <div className="flex items-center justify-between gap-2">
      <h3 className="ui-field-label">{t(mode === 'split' ? '任务验收标准' : '验收标准')}</h3>
      <button type="button" className="ui-next-action" onClick={() =>
        onChange([...criteria, { id: nextCriterionId(criteria), text: '' }])}>{t('新增')}</button>
    </div>
    {duplicates.size > 0 && <p id={alertId} role="alert" className="text-sm text-rose-700">{t('验收标准编号不能重复。')}</p>}
    {criteria.map((row, index) => {
      const duplicate = duplicates.has(row.id.trim()) && (strict || Boolean(row.text.trim()));
      return <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 @lg:grid-cols-[7rem_minmax(0,1fr)_auto]">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <input aria-label={t('验收标准 {p0} 编号', { p0: index + 1 })} required={strict} value={row.id}
            aria-invalid={duplicate || undefined} aria-describedby={duplicate ? alertId : undefined}
            placeholder={strict ? undefined : t('自动编号')}
            className="form-control form-control-compact w-28 min-w-0 font-mono"
            onChange={event => editRow(index, { id: event.target.value })} />
          {duplicate && <span aria-hidden="true" className="text-xs font-medium text-rose-700">{t('编号重复')}</span>}
        </div>
        <textarea aria-label={t('验收标准 {p0} 内容', { p0: index + 1 })}
          className="form-control col-span-2 row-start-2 h-auto w-full resize-y @lg:col-span-1 @lg:col-start-2 @lg:row-start-1"
          rows={2} required={strict} value={row.text} onChange={event => editRow(index, { text: event.target.value })} />
        <button type="button" aria-label={t('删除验收标准 {p0}', { p0: index + 1 })} disabled={strict && criteria.length === 1}
          className="ui-button ui-button-danger ui-button-compact" onClick={() =>
            onChange(criteria.filter((_, i) => i !== index))}>{t('删除')}</button>
      </div>;
    })}
    {mode === 'split' && !rows.length && <p className="ui-help">{t('请至少填写一条可验证的验收标准。')}</p>}
  </section>;
}
