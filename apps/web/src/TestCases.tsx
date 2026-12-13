import { DraftChanges } from './DraftChanges';
import { projectReadErrors } from './taskRefresh';
import { useQuery } from '@tanstack/react-query';
import { createTestCase, reviseTestCase, listTestAssets, type TestCaseDetail, type TestCaseContent } from './api';
import { useLocale } from './useLocale';
import { t } from './i18n';
import { MarkdownDocument } from './MarkdownDocument';
import { testingWorkspacePath } from './workspaceRouting';
import { TestAssociations, TestField, TestSelect, TestTags, TestVersionedReader, TestingEditorDialog, useTestingMutation, useTestingRevision } from './TestingShared';
import { type ExecutionCase, describeTestField, testCaseDraft, TEST_CASE_FIELDS, TEST_METHOD_LABELS, TEST_PRIORITY_LABELS } from './testing';
export function TestCaseContentView({ testCase, projectCode, showAssetLinks = true }: { testCase: TestCaseContent; projectCode: string; showAssetLinks?: boolean }) {
  return <><div className="flex flex-wrap gap-2 text-xs text-slate-600"><span className="rounded bg-cyan-50 px-2 py-1 text-cyan-700">{t(TEST_METHOD_LABELS[testCase.method])}</span><span className="rounded bg-slate-100 px-2 py-1">{t('优先级')} · {t(TEST_PRIORITY_LABELS[testCase.priority])}</span>{testCase.suite && <span className="rounded bg-slate-100 px-2 py-1">{t('测试套件')} · {testCase.suite}</span>}</div><TestTags tags={testCase.tags} />{testCase.preconditions && <section><h3 className="mb-2 text-sm font-semibold">{t('前置条件')}</h3><p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{testCase.preconditions}</p></section>}<section><h3 className="mb-3 text-sm font-semibold">{t('操作步骤与预期结果')}</h3><ol className="space-y-3">{testCase.steps.map((step, index) => <li key={index} className="rounded-xl border border-slate-200 p-4"><h4 className="mb-3 text-xs font-semibold text-cyan-700">{t('步骤 {number}', { number: index + 1 })}</h4><div className="grid gap-4 sm:grid-cols-2"><div><p className="mb-1 text-xs text-slate-500">{t('测试操作')}</p><p className="whitespace-pre-wrap break-words text-sm leading-6">{step.action}</p></div><div><p className="mb-1 text-xs text-slate-500">{t('预期结果')}</p><p className="whitespace-pre-wrap break-words text-sm leading-6">{step.expected}</p></div></div></li>)}</ol></section>{testCase.notes_markdown && <MarkdownDocument content={testCase.notes_markdown} />}{showAssetLinks && testCase.asset_codes.length > 0 && <section><h3 className="mb-2 text-sm font-semibold">{t('关联测试资料')}</h3><ul className="space-y-2">{testCase.asset_codes.map(code => <li key={code}><a className="break-all text-sm text-cyan-700 underline underline-offset-2" href={testingWorkspacePath(projectCode, 'assets', code)}>{code}</a></li>)}</ul></section>}{testCase.requirement_codes.length > 0 && <div className="text-xs leading-6 text-slate-500">{t('关联需求')}：{testCase.requirement_codes.join(' · ')}</div>}</>;
}
export function TestCaseReader({ document, onEdit, onRecord, requestedRevision, onRevisionChange }: {
  document: TestCaseDetail; requestedRevision?: number; onRevisionChange?: (revision: number | null) => void; onEdit: () => void; onRecord?: (source: ExecutionCase) => void;
}) {
  useLocale();
  return <TestVersionedReader document={document} category="case" onEdit={onEdit} requestedRevision={requestedRevision} onRevisionChange={onRevisionChange}
    actions={onRecord ? view => {
      const revision = 'revision' in view ? view.revision : view.current_revision;
      if (!Number.isSafeInteger(revision) || revision < 1) return null;
      const source = { code: document.code, project_code: document.project_code, title: view.title, revision };
      return <button type="button" className="ui-button ui-button-primary" onClick={() => onRecord(source)}>{t('记录此版结果')}</button>;
    } : undefined}
    render={view => <TestCaseContentView testCase={view} projectCode={document.project_code} />} />;
}
export function TestCaseEditor({ projectCode, initial, latest = initial, onClose, onSaved }: {
  projectCode: string; initial?: TestCaseDetail; latest?: TestCaseDetail;
  onClose: () => void; onSaved: (document: TestCaseDetail) => Promise<void> | void;
}) {
  useLocale();
  const { base, draft, content, setDraft, tags, setTags, changeSummary, setChangeSummary, valid, newer, dirty, blocked, merge, associations }
    = useTestingRevision<TestCaseContent>(projectCode, initial, latest, testCaseDraft);
  const assets = useQuery({ queryKey: ['test-assets', projectCode], queryFn: () => listTestAssets(projectCode), enabled: Boolean(valid) });
  const availableAssets = projectReadErrors([assets]).failed ? [] : assets.data?.filter(item => item.project_code === projectCode) ?? [];
  const { mutation, conflict, refresh, save } = useTestingMutation({
    projectCode, key: 'test-case', code: base.code, revision: base.revision, onSaved, onClose,
    input: { content, changeSummary },
    write: ({ content, changeSummary }, revision) => base.code && revision !== undefined
      ? reviseTestCase(base.code, { ...content, base_revision: revision, change_summary: changeSummary })
      : createTestCase(projectCode, content),
  });
  if (!valid) return null;
  const set = <K extends keyof TestCaseContent>(key: K, value: TestCaseContent[K]) => setDraft(current => ({ ...current, [key]: value }));
  return <TestingEditorDialog id="test-case-editor" title={initial ? '编辑测试用例' : '新建测试用例'}
    dirty={dirty} onClose={onClose} onSubmit={save} pending={mutation.isPending}
    error={!conflict && mutation.error} retryConflict={conflict && !newer ? refresh : undefined}
    reads={[...associations, assets]} submitLabel={initial ? '保存新版本' : '保存测试用例'} disabled={blocked || conflict || !draft.steps.length}>
    {newer && <DraftChanges key={newer.current_revision} revision={newer.current_revision} labels={TEST_CASE_FIELDS}
      base={base.values} draft={content} latest={testCaseDraft(newer)} format={describeTestField}
      onMerge={merged => { merge(merged); mutation.reset(); }} />}
    <TestField label={t('标题')}><input autoFocus required className="form-control w-full" value={draft.title} onChange={event => set('title', event.target.value)} /></TestField><TestField label={t('摘要')}><textarea className="form-control w-full" rows={2} value={draft.summary} onChange={event => set('summary', event.target.value)} /></TestField><div className="grid gap-4 sm:grid-cols-2"><TestSelect label={t('测试方式')} value={draft.method} values={TEST_METHOD_LABELS} onChange={value => set('method', value as TestCaseContent['method'])} /><TestSelect label={t('优先级')} value={draft.priority} values={TEST_PRIORITY_LABELS} onChange={value => set('priority', value as TestCaseContent['priority'])} /></div><TestField label={t('测试套件')}><input className="form-control w-full" value={draft.suite} onChange={event => set('suite', event.target.value)} placeholder={t('例如：发布冒烟、登录回归')} /></TestField><TestField label={t('前置条件')}><textarea className="form-control w-full" rows={3} value={draft.preconditions} onChange={event => set('preconditions', event.target.value)} /></TestField><fieldset><legend className="ui-field-label">{t('操作步骤与预期结果')}</legend><ol className="mt-3 space-y-3">{draft.steps.map((step, index) => <li key={index} className="space-y-3 rounded-xl border border-slate-200 p-3"><div className="flex items-center justify-between gap-2"><h3 className="text-xs font-semibold">{t('步骤 {number}', { number: index + 1 })}</h3><button type="button" disabled={draft.steps.length === 1} className="ui-context-action" onClick={() => set('steps', draft.steps.filter((_, current) => current !== index))}>{t('移除步骤')}</button></div><TestField label={t('测试操作')}><textarea required className="form-control w-full" rows={2} value={step.action} onChange={event => set('steps', draft.steps.map((item, current) => current === index ? { ...item, action: event.target.value } : item))} /></TestField><TestField label={t('预期结果')}><textarea required className="form-control w-full" rows={2} value={step.expected} onChange={event => set('steps', draft.steps.map((item, current) => current === index ? { ...item, expected: event.target.value } : item))} /></TestField></li>)}</ol><button type="button" className="ui-button ui-button-secondary mt-3" onClick={() => set('steps', [...draft.steps, { action: '', expected: '' }])}>{t('添加步骤')}</button></fieldset><TestField label={t('Markdown 说明')}><textarea className="form-control w-full" rows={5} value={draft.notes_markdown} onChange={event => set('notes_markdown', event.target.value)} /></TestField><TestAssociations sources={associations} moduleCode={draft.module_code} requirements={draft.requirement_codes} onModule={value => set('module_code', value)} onRequirements={value => set('requirement_codes', value)} /><fieldset><legend className="ui-field-label">{t('关联测试资料')}</legend><div className="mt-2 max-h-40 space-y-2 overflow-y-auto rounded-lg border border-slate-200 p-3">{availableAssets.map(asset => <label key={asset.code} className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={draft.asset_codes.includes(asset.code)} onChange={event => set('asset_codes', event.target.checked ? [...draft.asset_codes, asset.code] : draft.asset_codes.filter(code => code !== asset.code))} /><span>{asset.title} · r{asset.current_revision}</span></label>)}{!availableAssets.length && <p className="text-xs text-slate-500">{t('暂无测试资料。')}</p>}</div></fieldset><TestField label={t('标签（逗号分隔）')}><input className="form-control w-full" value={tags} onChange={event => setTags(event.target.value)} /></TestField>{initial && <TestField label={t('变更说明')}><input required className="form-control w-full" value={changeSummary} onChange={event => setChangeSummary(event.target.value)} /><span className="mt-1 block text-xs font-normal text-slate-500">{t('基于第 {value0} 版创建新版本，保留已有历史。', { value0: String(base.revision) })}</span></TestField>}</TestingEditorDialog>;
}
