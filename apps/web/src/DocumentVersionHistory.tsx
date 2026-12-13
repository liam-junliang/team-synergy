import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { readDocumentRevision, type DocumentRevisionBodies, type DocumentRevisionIndex } from './api';
import { userFacingError } from './apiError';
import { t, getLocale, formatRevisionSummary } from './i18n.ts';

export function documentRevisionKey(kind: keyof DocumentRevisionBodies, document: DocumentRevisionIndex, revision: number) {
  return ['document-version', kind, document.project_code, document.source_kind, document.document_code, revision,
    document.revisions.find(row => row.revision === revision)?.revision_code] as const;
}

// A historical view never borrows content, a preview or download actions from the current version.
export function DocumentVersionContent<K extends keyof DocumentRevisionBodies>({ kind, document, revision, onReturn, children }: {
  kind: K;
  document: DocumentRevisionIndex;
  revision: number;
  onReturn: () => void;
  children: (value: DocumentRevisionBodies[K]) => ReactNode;
}) {
  const query = useQuery({
    queryKey: documentRevisionKey(kind, document, revision),
    queryFn: () => readDocumentRevision(kind, document, revision),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always',
  });
  if (query.isSuccess) return children(query.data);
  return <div className="space-y-3 p-5">
    <p className="ui-field-label">{t('第 {version} 版 · 只读', { version: revision })}</p>
    {query.isError ? <p role="alert" className="text-sm text-rose-700">{userFacingError(query.error)}</p>
      : <p role="status" className="ui-help">{t('正在读取文档…')}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className="ui-button ui-button-secondary" onClick={onReturn}>{t('返回当前版本')}</button>
      {query.isError && <button type="button" className="ui-button ui-button-primary" onClick={() => void query.refetch()}>{t('重试')}</button>}
    </div>
  </div>;
}

interface VersionHistoryDocument {
  current_revision: number;
  revisions: Array<{
    revision_code: string;
    revision: number;
    change_summary: string;
    created_at: string;
  }>;
}

export function formatDocumentDate(value: string | null | undefined): string {
  if (!value) return t("时间未知");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(getLocale(), { hour12: false });
}

export function DocumentVersionHistory({ document, viewRevision, onSelect, onClose, id = 'document-version-history' }: {
  document: VersionHistoryDocument;
  viewRevision: number | null;
  onSelect: (revision: number | null) => void;
  onClose: (reason: 'selection' | 'dismiss') => void;
  id?: string;
}) {
  function select(revision: number) {
    onSelect(revision === document.current_revision ? null : revision);
    if (typeof window !== 'undefined' && window.matchMedia?.('(width < 80rem)').matches) onClose('selection');
  }
  return <aside id={id} aria-labelledby={`${id}-heading`} className="absolute inset-y-0 right-0 z-20 w-60 max-w-full min-h-0 overflow-y-auto border-l border-slate-200 bg-slate-50 p-4 shadow-lg xl:static xl:w-auto xl:shadow-none">
    <div className="flex items-center justify-between gap-2"><h3 id={`${id}-heading`} className="ui-field-label">{t("版本记录")}</h3><button type="button" onClick={() => onClose('dismiss')} className="ui-context-action" aria-label={t("收起版本记录")}>{t("收起")}</button></div>
    <div className="mt-3 space-y-2">{document.revisions.map(revision => <button key={revision.revision_code} type="button" aria-pressed={(viewRevision ?? document.current_revision) === revision.revision} onClick={() => select(revision.revision)} className={`w-full rounded-xl border p-3 text-left transition ${(viewRevision ?? document.current_revision) === revision.revision ? 'border-cyan-300 bg-white shadow-sm' : 'border-transparent hover:border-slate-200 hover:bg-white'}`}>
      <div className="flex items-center justify-between gap-2"><strong className="text-xs text-slate-800">{t('第 {version} 版', { version: revision.revision })}</strong>{revision.revision === document.current_revision && <span className="rounded bg-cyan-100 px-1.5 py-0.5 text-[11px] font-semibold text-cyan-700">{t("当前")}</span>}</div>
      <p className="ui-help mt-1 line-clamp-2">{formatRevisionSummary(revision)}</p><p className="ui-meta mt-2">{formatDocumentDate(revision.created_at)}</p>
    </button>)}</div>
  </aside>;
}
