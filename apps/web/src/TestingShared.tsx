import { useEffect, useId, useRef, useState, type ReactNode, type RefObject, type Ref } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { listRequirements, type TestAssetContent, type TestAssetDetail, type TestCaseContent, type TestCaseDetail, type TestExecutionDetail } from './api';
import { projectModulesQuery } from './projectModulesQuery';
import { t } from './i18n';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import { ApiError, userFacingError } from './apiError';
import { sameDraftValue } from './draftFields';
import { isTestingRevisionConflict, splitTestTags, testCommitError } from './testing';
import { projectReadErrors, useProjectReadPaused } from './taskRefresh';
import { DocumentVersionHistory, formatDocumentDate } from './DocumentVersionHistory';
import { DocumentReaderHeader } from './DocumentReaderHeader';
import type { TestDocumentMetadata, TestRevisionMetadata } from '../../../packages/contracts/src/testing';

export function TestingError({ error }: { error: unknown }) { return error ? <p role="alert" className="break-words rounded-lg bg-rose-50 p-3 text-sm leading-6 text-rose-700">{t(userFacingError(error))}</p> : null; }
export function TestField({ label, children }: { label: string; children: ReactNode }) { return <label className="ui-field-label block min-w-0">{t(label)}<span className="mt-1.5 block">{children}</span></label>; }
export function TestFieldHint({ message, action, target }: {
  message?: string; action: string; target: RefObject<HTMLElement | null>;
}) {
  function locate() {
    target.current?.focus({ preventScroll: true });
    target.current?.scrollIntoView({ block: 'center' });
  }
  return <div className="text-sm leading-6 text-slate-600">
    {message && <span role="status">{message} </span>}
    <button type="button" className="ui-next-action" onClick={locate}>{action}</button>
  </div>;
}

export function TestCommitField({ label, value, onChange, required = false, inputRef }: {
  label: string; value: string; onChange: (value: string) => void; required?: boolean; inputRef?: Ref<HTMLInputElement>;
}) {
  const id = useId();
  const error = testCommitError(value);
  return <TestField label={label}>
    <input className="form-control w-full font-mono" ref={inputRef} spellCheck={false} autoComplete="off" value={value}
      required={required} aria-label={label} aria-invalid={Boolean(error)} aria-describedby={error ? id : undefined}
      onChange={event => onChange(event.target.value.trim())} />
    {error && <span role="status" id={id} className="mt-1 block text-xs font-normal leading-5 text-rose-700">{error}</span>}
  </TestField>;
}
export function TestEmpty({ children }: { children: ReactNode }) { return <p className="rounded-xl border border-dashed border-slate-200 bg-white p-8 text-center text-sm leading-6 text-slate-500">{children}</p>; }
export function TestTags({ tags }: { tags: string[] }) { return <div className="flex flex-wrap gap-1.5">{tags.map(tag => <span key={tag} className="rounded bg-slate-100 px-2 py-1 text-xs text-slate-600">{tag}</span>)}</div>; }
export function TestSelect({ label, value, values, onChange, empty, translateOptions = true }: { label: string; value: string; values: Record<string, string>; onChange: (value: string) => void; empty?: string; translateOptions?: boolean }) { return <TestField label={label}><select className="form-control w-full" value={value} onChange={event => onChange(event.target.value)}>{empty !== undefined && <option value="">{t(empty)}</option>}{Object.entries(values).map(([key, name]) => <option key={key} value={key}>{translateOptions ? t(name) : name}</option>)}</select></TestField>; }
export function TestAssociations({ sources, moduleCode, requirements, onModule, onRequirements }: {
  sources: ReturnType<typeof useTestingRevision>['associations'];
  moduleCode: string | null; requirements: string[];
  onModule: (code: string | null) => void; onRequirements: (codes: string[]) => void;
}) {
  const [moduleQuery, requirementQuery] = sources;
  const modules = projectReadErrors([moduleQuery]).failed ? [] : moduleQuery.data ?? [];
  const options = projectReadErrors([requirementQuery]).failed ? [] : requirementQuery.data ?? [];
  return <div className="space-y-4"><TestSelect label={t('功能模块')} value={moduleCode ?? ''} translateOptions={false} values={Object.fromEntries(modules.map(item => [item.code, item.name]))} empty={t('不关联模块')} onChange={value => onModule(value || null)} /><fieldset><legend className="ui-field-label">{t('关联需求（可多选）')}</legend><div className="mt-2 max-h-40 space-y-2 overflow-y-auto rounded-lg border border-slate-200 p-3">{options.map(item => <label key={item.code} className="flex items-start gap-2 text-sm"><input type="checkbox" checked={requirements.includes(item.code)} onChange={event => onRequirements(event.target.checked ? [...requirements, item.code] : requirements.filter(code => code !== item.code))} className="mt-1" /><span className="min-w-0 break-words">{item.title}</span></label>)}{!options.length && <p className="text-xs text-slate-500">{t('暂无可关联需求。')}</p>}</div></fieldset></div>;
}
export async function invalidateTestingQueries(client: QueryClient, projectCode: string, code?: string) {
  const lists = ['test-cases', 'test-assets', 'test-executions', 'handoff-library', 'defects'].map(key => [key, projectCode]);
  const details = code ? ['test-case', 'test-asset', 'test-execution', 'handoff-document'].map(key => [key, code]) : [];
  await Promise.all([...lists, ...details].map(queryKey => client.invalidateQueries({ queryKey })));
}
export function TestingEditorDialog({ id, title, onClose, onSubmit, pending, error, hint, children, submitLabel = '保存',
  description = '内容按版本保存；已有历史和执行结果保持不变。', disabled = false, dirty, retryConflict, reads = [] }: {
  id: string; title: string; description?: string; onClose: () => void; onSubmit: () => void;
  pending: boolean; error: unknown; hint?: ReactNode; children: ReactNode; submitLabel?: string;
  disabled?: boolean; dirty: boolean; retryConflict?: () => void;
  reads?: Parameters<typeof projectReadErrors>[0];
}) {
  const paused = useProjectReadPaused();
  const { failed, retry } = projectReadErrors(reads);
  const retryRead = failed?.refetch ?? retry;
  return <WorkspaceFormDialog id={id} title={t(title)} description={t(description)} size="wide" dirty={dirty}
    onClose={onClose} onSubmit={onSubmit} pending={pending} submitLabel={t(submitLabel)}
    submitDisabled={disabled || paused || Boolean(retryConflict || retryRead)}
    leading={retryConflict ? <div role="alert" className="text-sm leading-6 text-amber-800">
      {t('其他成员已保存新版本，当前草稿已保留。请重新同步后核对修改。')}
      <button type="button" className="ml-2 font-semibold underline underline-offset-2" onClick={retryConflict}>{t('重新同步')}</button>
    </div> : retryRead ? <div className="space-y-2">
      <TestingError error={failed?.error ?? reads.find(read => read.isError)?.error} />
      <button type="button" className="ui-next-action" onClick={() => retryRead()}>{t('重新同步')}</button>
    </div> : error ? <TestingError error={error} /> : hint}>
    <div className="space-y-4">{children}</div>
  </WorkspaceFormDialog>;
}
export function TestVersionedReader<T extends TestDocumentMetadata & { title: string; summary: string; revisions: Array<TestRevisionMetadata & { title: string; summary: string }> }>({ document, category, onEdit, render, embedded = false, actions, renderNotice, requestedRevision, onRevisionChange }: { document: T; category: 'case' | 'asset'; onEdit: () => void; render: (view: T | T['revisions'][number]) => ReactNode; embedded?: boolean; actions?: (view: T | T['revisions'][number]) => ReactNode; renderNotice?: (revision: number) => ReactNode; requestedRevision?: number; onRevisionChange?: (revision: number | null) => void }) {
  const [localRevision, setLocalRevision] = useState<number | null>(requestedRevision ?? null);
  const revision = onRevisionChange ? requestedRevision ?? null : localRevision;
  const setRevision = onRevisionChange ?? setLocalRevision;
  const [history, setHistory] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const selected = revision === null ? undefined : document.revisions.find(item => item.revision === revision);
  if (revision !== null && !selected) return <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-5">
    <TestingError error={t(category === 'case' ? '所请求的用例版本不存在。' : '所请求的资料版本不存在。')} />
    <button type="button" className="ui-button ui-button-secondary" onClick={() => setRevision(null)}>{t('返回当前版本')}</button>
  </div>;
  const viewed = selected ?? document;
  const close = () => { setHistory(false); toggle.current?.focus(); };
  return <article className={`relative grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-clip bg-white ${embedded ? '' : 'rounded-2xl border border-slate-200 shadow-sm'} ${history ? 'xl:grid-cols-[minmax(0,1fr)_240px]' : ''}`} onKeyDown={event => { if (history && event.key === 'Escape') { event.stopPropagation(); close(); } }}><div className="min-w-0"><DocumentReaderHeader title={viewed.title} summary={viewed.summary} breadcrumb={<span>{t(category === 'case' ? '测试用例' : '测试资料')}</span>} metadata={<><span>r{selected?.revision ?? document.current_revision} · {formatDocumentDate(selected?.created_at ?? document.updated_at)}</span><code className="break-all">{document.code}</code></>} actionsLabel={t(category === 'case' ? '测试用例操作' : '测试资料操作')} notice={<>{selected && <p role="status" className="mt-3 text-sm text-amber-700">{t(selected.revision === document.current_revision ? '正在查看指定版本 r{revision}。' : '正在查看历史版本 r{revision}。', { revision: selected.revision })}</p>}{renderNotice?.(selected?.revision ?? document.current_revision)}</>}>{actions?.(viewed)}{selected ? <button type="button" className="ui-button ui-button-secondary" onClick={() => setRevision(null)}>{t('返回当前版本')}</button> : document.can_edit && <button type="button" className="ui-button ui-button-secondary" onClick={onEdit}>{t('编辑当前版本')}</button>}<button ref={toggle} type="button" className="ui-button ui-button-secondary" aria-expanded={history} aria-controls={`testing-history-${document.code}`} onClick={() => setHistory(!history)}>{t('版本记录')}</button></DocumentReaderHeader><div className="min-w-0 space-y-5 p-4 sm:p-6">{render(viewed)}</div></div>{history && <DocumentVersionHistory id={`testing-history-${document.code}`} document={document} viewRevision={revision} onSelect={setRevision} onClose={close} />}</article>;
}
type TestDetail = TestCaseDetail | TestAssetDetail | TestExecutionDetail;

export function useTestingMutation<T extends TestDetail, V>({ projectCode, key, code, revision, input, write, onSaved, onClose, refreshReferences }: {
  projectCode: string; key: 'test-case' | 'test-asset' | 'test-execution'; code?: string; revision?: number;
  input: V; write: (value: V, baseRevision?: number) => Promise<T>; onSaved: (value: T) => void | Promise<void>; onClose: () => void;
  refreshReferences?: () => void;
}) {
  const client = useQueryClient();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const refresh = () => void invalidateTestingQueries(client, projectCode, code);
  const mutation = useMutation({
    mutationFn: async ({ value, revision }: { value: V; revision?: number }) => {
      const saved = await write(value, revision);
      if (!saved.code || saved.project_code !== projectCode || (code && saved.code !== code)
        || (key !== 'test-execution' && (!('current_revision' in saved) || !Number.isSafeInteger(saved.current_revision)
          || saved.current_revision <= (revision ?? 0)))) throw new Error(t('测试记录读取不完整，请重新同步。'));
      return saved;
    },
    onSuccess: async saved => {
      if (!active.current) return;
      client.setQueryData([key, saved.code], saved);
      void invalidateTestingQueries(client, projectCode, saved.code);
      await onSaved(saved);
    },
    onError: (error, { revision }) => {
      if (!active.current) return;
      // A referenced revision or defect may disappear without invalidating the open form.
      if (key === 'test-execution' && error instanceof ApiError &&
        ((error.status === 404 && ['testing_revision_not_found', 'test_case_not_found', 'test_asset_not_found', 'defect_not_found'].includes(error.code))
          || ['testing_defect_changed', 'defect_feature_archived'].includes(error.code))) {
        refresh();
        refreshReferences?.();
      } else if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) {
        refresh();
        void client.invalidateQueries({ queryKey: ['project', projectCode] });
        onClose();
      } else if ((revision !== undefined && isTestingRevisionConflict(error))
        || (error instanceof ApiError && error.code === 'testing_defect_conflict')) {
        refresh();
      }
    },
  });
  const conflict = revision !== undefined && isTestingRevisionConflict(mutation.error);
  // Bind the values and their revision together at the actual submit event.
  return { mutation, conflict, refresh, save: () => mutation.mutate({ value: input, revision }) };
}

export function useTestingRevision<T extends TestAssetContent | TestCaseContent>(
  projectCode: string, initial: (T & TestDocumentMetadata) | undefined, latest: (T & TestDocumentMetadata) | undefined,
  draftOf: (value?: T) => T,
) {
  const [base, setBase] = useState(() => ({ projectCode, code: initial?.code, revision: initial?.current_revision, values: draftOf(initial) }));
  const [draft, setDraft] = useState(base.values);
  const [tags, setTags] = useState(draft.tags.join(', '));
  const [changeSummary, setChangeSummary] = useState('');
  const paused = useProjectReadPaused();
  const valid = base.projectCode === projectCode && base.code === initial?.code && (!initial || (
    initial.can_edit && initial.project_code === projectCode && Boolean(base.code) && base.revision !== undefined
    && Number.isSafeInteger(base.revision) && base.revision > 0 && latest?.can_edit && latest.project_code === projectCode
    && latest.code === base.code && Number.isSafeInteger(latest.current_revision) && latest.current_revision >= base.revision
  ));
  const newer = valid && latest && base.revision !== undefined && latest.current_revision > base.revision ? latest : undefined;
  const modules = useQuery({ ...projectModulesQuery(projectCode), enabled: Boolean(valid) });
  const requirements = useQuery({ queryKey: ['requirements', projectCode], queryFn: () => listRequirements(projectCode), enabled: Boolean(valid) });
  const content = { ...draft, tags: splitTestTags(tags) };
  const dirty = changeSummary !== '' || tags !== base.values.tags.join(', ') || !sameDraftValue(content, base.values);
  function merge(next: T) {
    if (!newer || paused) return;
    setBase({ ...base, revision: newer.current_revision, values: draftOf(newer) });
    setDraft(next);
    setTags(next.tags.join(', '));
  }
  const blocked = !valid || paused || Boolean(newer) || !draft.title.trim() || (Boolean(initial) && !changeSummary.trim());
  return { base, draft, content, setDraft, tags, setTags, changeSummary, setChangeSummary, valid, newer, dirty, blocked, merge,
    associations: [modules, requirements] as const };
}
