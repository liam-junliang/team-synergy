import { useEffect, useId, useRef, useState } from 'react';
import { mergeDraftFields, sameDraftValue, type DraftChoices } from './draftFields';
import { t } from './i18n';

type Choice = { mine: unknown; latest: unknown; keep: 'mine' | 'latest' };

export function DraftChanges<T extends object>({ base, draft, latest, labels, format, revision, onMerge }: {
  base: T; draft: T; latest: T;
  labels: Record<keyof T, string>;
  format?: (key: keyof T, value: T[keyof T]) => string;
  revision?: number;
  onMerge: (merged: T) => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (revision !== undefined) panel.current?.scrollIntoView({ block: 'nearest' });
  }, [revision]);
  const [decisions, setDecisions] = useState<Partial<Record<keyof T, Choice>>>({});
  const choices: DraftChoices<T> = {};
  // Never let a previous choice discard edits made after the comparison was shown.
  for (const key of Object.keys(decisions) as (keyof T)[]) {
    const item = decisions[key];
    if (item && sameDraftValue(item.mine, draft[key]) && sameDraftValue(item.latest, latest[key])) {
      choices[key] = item.keep;
    }
  }
  const result = mergeDraftFields(base, draft, latest, choices);

  function preview(key: keyof T, value: T[keyof T], title: string) {
    const text = (format ? format(key, value) : String(value ?? '')) || t('未填写');
    return <div className="min-w-0">
      <p className="ui-meta">{title}</p>
      <p tabIndex={text.length > 240 || text.split('\n', 8).length >= 8 ? 0 : undefined}
        className="max-h-48 overflow-auto whitespace-pre-wrap text-slate-800 [overflow-wrap:anywhere]">{text}</p>
    </div>;
  }

  return <div ref={panel} className={revision === undefined ? 'space-y-3' : 'space-y-3 rounded-lg bg-amber-50 p-3 text-sm leading-6 text-amber-950'}>
    {revision !== undefined && <p role="alert" className="font-semibold">{t('文档已更新至第 {version} 版，你的修改已保留。', { version: revision })}</p>}
    <p>{t('核对后合并到草稿，再手动保存。')}</p>
    {result.changed.map(key => <fieldset className="min-w-0 space-y-2 rounded-lg border border-amber-200 bg-white px-3 py-2" key={String(key)}>
      <legend className="px-1 font-semibold">{t(labels[key])}</legend>
      <div className="grid gap-3 sm:grid-flow-col sm:auto-cols-fr">
        {preview(key, latest[key], t('最新内容'))}
        {result.conflicts.includes(key) && preview(key, draft[key], t('我的草稿'))}
      </div>
      {result.conflicts.includes(key) && <div className="flex flex-wrap gap-x-4 gap-y-1">
        {(['latest', 'mine'] as const).map(keep => <label key={keep} className="flex items-center gap-2 py-1 font-medium">
          <input type="radio" name={id + '-' + String(key)} checked={choices[key] === keep} className="accent-cyan-700"
            onChange={() => setDecisions({ ...decisions, [key]: { keep, mine: draft[key], latest: latest[key] } })} />
          {t(keep === 'mine' ? '保留我的修改' : '使用最新内容')}
        </label>)}
      </div>}
    </fieldset>)}
    <div className="flex flex-wrap items-center gap-2">
      <button className="ui-button ui-button-secondary" type="button" disabled={!result.draft}
        onClick={() => result.draft && onMerge(result.draft)}>{t('合并到草稿')}</button>
      {!result.draft && <p>{t('双方都改过的内容，请逐项选择保留哪个版本。')}</p>}
    </div>
  </div>;
}
