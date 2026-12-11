import type { ExperienceEvidence } from './experienceApi';
import { t } from './i18n';

export const conditionFields = [['system', '系统', 100], ['version', '版本', 100], ['symptom', '症状', 256]] as const;
export const emptyEvidence: ExperienceEvidence = { source: '', kind: 'memory', quote: '' };
const inputClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100';

export function ExperienceEvidenceFields({ evidence, onChange }: {
  evidence: ExperienceEvidence[]; onChange: (next: ExperienceEvidence[]) => void;
}) {
  function update(index: number, patch: Partial<ExperienceEvidence>) {
    onChange(evidence.map((item, i) => i === index ? { ...item, ...patch } : item));
  }
  return <div className="space-y-2">
    {evidence.map((item, index) => <div key={index} className="grid gap-2 rounded-lg border border-slate-200 p-2 sm:grid-cols-2">
      <label className="text-xs">{t('证据类型')}<select className={inputClass} value={item.kind} onChange={event => update(index, { kind: event.target.value as ExperienceEvidence['kind'] })}>
        <option value="memory">{t('记忆来源')}</option><option value="test_result">{t('测试结果')}</option>
      </select></label>
      <label className="text-xs">{t('来源编号')}<input className={inputClass} required minLength={20} maxLength={20} value={item.source} onChange={event => update(index, { source: event.target.value })} /></label>
      <label className="text-xs sm:col-span-2">{t('原文引用')}<textarea className={inputClass} required maxLength={600} value={item.quote} onChange={event => update(index, { quote: event.target.value })} /></label>
      {evidence.length > 1 && <button className="ui-context-action justify-self-start" type="button" onClick={() => onChange(evidence.filter((_, i) => i !== index))}>{t('移除证据')}</button>}
    </div>)}
    <button className="ui-context-action" type="button" disabled={evidence.length >= 8} onClick={() => onChange([...evidence, { ...emptyEvidence }])}>{t('添加证据')}</button>
  </div>;
}
