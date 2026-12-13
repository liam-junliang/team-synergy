import type { ReactNode } from 'react';
import { connectionFailed, userFacingError } from './apiError';
import { t } from './i18n';
import { useLocale } from './useLocale';

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="ui-field-label block min-w-0">
    {label}{hint && <span className="ml-2 text-xs font-normal text-slate-500">{hint}</span>}
    <span className="mt-1.5 block">{children}</span>
  </label>;
}

export function EmptyHint({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-slate-300 bg-white px-5 py-8 text-center">
    <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
    <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-slate-600">{description}</p>
    {action}
  </div>;
}

export function ErrorMessage({ prefix, error }: { prefix: string; error: Error }) {
  useLocale();
  return <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 [overflow-wrap:anywhere]">
    {!connectionFailed(error) && <strong>{prefix} </strong>}{userFacingError(error, 'write')}
  </p>;
}

export function WorkbenchLoading({ label }: { label: string }) {
  return <div role="status" className="flex min-h-56 flex-1 items-center justify-center bg-slate-50 text-sm text-slate-500">{label}</div>;
}

export function WorkbenchError({ error, retry }: { error: unknown; retry?: () => void }) {
  useLocale();
  return <div role="alert" className="m-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <p className="font-semibold">{t('暂时无法显示此页面')}</p>
      <p className="mt-1">{userFacingError(error)}</p>
    </div>
    {retry && <button type="button" className="ui-button ui-button-secondary" onClick={() => retry()}>{t('重试')}</button>}
  </div>;
}
