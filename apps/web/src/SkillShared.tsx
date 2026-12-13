import { useState } from 'react';
import { t } from './i18n';

export function SkillError({ error }: { error: unknown }) {
  return error ? <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{t(error instanceof Error ? error.message : String(error))}</p> : null;
}

export function useCopy(value: string, fallback: string) {
  const [result, setResult] = useState<{ value: string; copied: boolean }>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult({ value, copied: true });
    } catch { setResult({ value, copied: false }); }
  }
  const copied = result?.value === value ? result.copied : undefined;
  return { copy, failed: copied === false, status: copied === undefined ? '' : copied ? t('已复制') : fallback };
}

export function CopyCode({ value, label }: { value: string; label: string }) {
  const { copy, status } = useCopy(value, t('请选中编码后手动复制。'));
  return <div className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs">
    <code className="min-w-0 select-all break-all text-slate-600">{value}</code>
    <button type="button" title={label} aria-label={label} className="ui-context-action ui-context-action-accent !h-8 !px-1.5" onClick={() => void copy()}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="size-4">
        <rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 6V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1" />
      </svg>
    </button>
    <span role="status" className="text-slate-600 empty:hidden">{status}</span>
  </div>;
}

export function CopyCommand({ command, copyLabel = t('复制'), compact }: { command: string; copyLabel?: string; compact?: boolean }) {
  const { copy, status, failed } = useCopy(command, t('复制不可用，请手动选择命令。'));
  const showText = !compact || failed;
  const button = <button type="button" onClick={() => void copy()} className={showText
    ? 'ui-button ui-button-compact shrink-0 border-slate-600 text-white hover:bg-slate-800'
    : 'ui-button ui-button-secondary'}>{copyLabel}</button>;
  return <div className="min-w-0">
    {showText ? <div className="flex flex-col items-start gap-3 rounded-xl bg-slate-950 p-3 text-slate-100 sm:flex-row sm:p-4">
      <pre className="min-w-0 max-w-full flex-1 select-all overflow-x-auto whitespace-pre-wrap text-xs leading-5 [overflow-wrap:anywhere]"><code>{command}</code></pre>
      {button}
    </div> : button}
    <p role="status" className="mt-1 text-xs text-slate-600 empty:hidden">{status}</p>
  </div>;
}
