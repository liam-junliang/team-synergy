import { useDeferredValue, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { currentPrincipalCode, getTestCase, getTestAsset, getTestExecution, listTestCases, listTestAssets, listTestExecutions, type TestCaseDetail, type TestAssetDetail } from './api';
import { useProjectModuleList } from './projectModulesQuery';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { useProjectAccess } from './useProjectAccess';
import { testingWorkspacePath } from './workspaceRouting';
import { navigateWorkspace } from './workspaceNavigation';
import { TestCaseEditor, TestCaseReader } from './TestCases';
import { TestAssetEditor, TestAssetReader } from './TestAssets';
import { TestExecutionEditor, TestExecutionReader } from './TestExecutions';
import { TestEmpty, TestingError } from './TestingShared';
import { type ExecutionCase, TEST_METHOD_LABELS, TEST_PURPOSE_LABELS, TEST_STORAGE_LABELS } from './testing';
import { formatDocumentDate } from './DocumentVersionHistory';
import { DocumentDirectory } from './DocumentDirectory';
import { projectReadErrors, ProjectSyncBoundary } from './taskRefresh';
import { WorkbenchError } from './WorkspaceFeedback';
export type TestingTab = 'cases' | 'assets' | 'executions';
export function TestingWorkbench({ projectCode, tab = 'cases', itemCode, revision, resultCode }: {
  projectCode: string; tab?: TestingTab; itemCode?: string; revision?: string; resultCode?: string;
}) {
  useLocale();
  const [search, setSearch] = useState(''); const query = useDeferredValue(search);
  const [module, setModule] = useState(''); const [suite, setSuite] = useState(''); const [method, setMethod] = useState('');
  const [purpose, setPurpose] = useState(''); const [storage, setStorage] = useState('');
  const route = { projectCode, tab, itemCode, revision, resultCode };
  const [editor, setEditor] = useState<(typeof route & { testCase?: TestCaseDetail; asset?: TestAssetDetail; execution?: ExecutionCase }) | null>(null);
  const [destination, setDestination] = useState<string>();
  // Wait until the saved form has released its navigation guard.
  useEffect(() => {
    if (!destination) return;
    setDestination(undefined);
    navigateWorkspace(destination);
  }, [destination]);
  const { project, canWrite, keepWriteDraft } = useProjectAccess(projectCode);
  const filters = Object.fromEntries(Object.entries({ q: query, module_code: module, suite, method }).filter(([, value]) => value));
  const assetFilters = Object.fromEntries(Object.entries({ q: query, purpose, storage_kind: storage }).filter(([, value]) => value));
  const cases = useQuery({ queryKey: ['test-cases', projectCode, filters], queryFn: () => listTestCases(projectCode, filters), enabled: tab === 'cases' });
  const assets = useQuery({ queryKey: ['test-assets', projectCode, assetFilters], queryFn: () => listTestAssets(projectCode, assetFilters), enabled: tab === 'assets' });
  const executions = useQuery({ queryKey: ['test-executions', projectCode, query], queryFn: () => listTestExecutions(projectCode, query), enabled: tab === 'executions' });
  const modules = useProjectModuleList(projectCode, tab === 'cases');
  const list = tab === 'cases' ? cases : tab === 'assets' ? assets : executions;
  const rows = list.data?.filter(row => row.project_code === projectCode) ?? [];
  const sameRoute = editor?.projectCode === projectCode && editor.tab === tab && editor.itemCode === itemCode && editor.revision === revision && editor.resultCode === resultCode;
  const original = sameRoute ? editor.testCase ?? editor.asset : undefined;
  // A background reorder must not change which record an open form is editing.
  const selectedCode = itemCode ?? (sameRoute ? editor.execution?.code : undefined) ?? original?.code ?? rows[0]?.code;
  const selectedCase = useQuery({ queryKey: ['test-case', selectedCode], queryFn: () => getTestCase(selectedCode ?? ''), enabled: tab === 'cases' && Boolean(selectedCode) });
  const selectedAsset = useQuery({ queryKey: ['test-asset', selectedCode], queryFn: () => getTestAsset(selectedCode ?? ''), enabled: tab === 'assets' && Boolean(selectedCode) });
  const selectedExecution = useQuery({ queryKey: ['test-execution', selectedCode], queryFn: () => getTestExecution(selectedCode ?? ''), enabled: tab === 'executions' && Boolean(selectedCode) });
  const detail = tab === 'cases' ? selectedCase : tab === 'assets' ? selectedAsset : selectedExecution;
  const mismatch = detail.data && (detail.data.project_code !== projectCode || detail.data.code !== selectedCode);
  const requestedRevision = revision === undefined ? undefined : Number(revision);
  const invalidRevision = tab !== 'executions' && revision !== undefined && (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(requestedRevision));
  const tabLabel = tab === 'cases' ? '测试用例' : tab === 'assets' ? '测试资料' : '执行记录';
  const directoryLabel = tab === 'cases' ? '测试用例列表' : tab === 'assets' ? '测试资料列表' : '执行记录列表';
  const filtered = Boolean(search || query || (tab === 'cases' && (module || suite || method))
    || (tab === 'assets' && (purpose || storage)));
  const empty = tab === 'cases' ? '还没有测试用例。' : tab === 'assets' ? '暂无测试资料。' : '还没有执行记录。';
  const start = tab === 'cases' ? '新建用例，写下操作步骤和预期结果。' : tab === 'assets'
    ? '添加操作指南、测试数据或报告，再从用例和执行记录引用。' : '请先准备测试用例，完成测试后记录实际结果。';
  function clearFilters() {
    setSearch(''); setModule(''); setSuite(''); setMethod(''); setPurpose(''); setStorage('');
  }
  const action = tab === 'cases' ? '新建测试用例' : tab === 'assets' ? '新建测试资料' : '记录测试执行';
  const listed = rows.find(row => row.code === selectedCode);
  const { failed, retry: retryRead } = projectReadErrors([project, list, detail]);
  const currentProject = project.data?.code === projectCode && project.data.status === 'active';
  const keepDraft = currentProject && keepWriteDraft && !failed && !mismatch && !invalidRevision;
  const versioned = detail.data && 'current_revision' in detail.data ? detail.data : undefined;
  const stale = !mismatch && versioned && listed && 'current_revision' in listed && listed.current_revision > versioned.current_revision;
  const { refetch } = detail;
  useEffect(() => {
    if (stale && !failed) void refetch();
  }, [stale, failed, refetch]);
  const retry = stale ? () => void refetch() : retryRead;
  const canCreate = currentProject && canWrite && !failed && !retry && !mismatch && !invalidRevision;
  const editable = versioned?.can_edit && (!listed || !('can_edit' in listed) || listed.can_edit)
    && Number.isSafeInteger(versioned.current_revision) && versioned.current_revision > 0;
  const canEdit = canCreate && Boolean(editable);
  const keepEditor = sameRoute && keepDraft && (!original || (editable && original.code === versioned?.code
    && versioned.current_revision >= original.current_revision));
  if (editor && !keepEditor) setEditor(null);
  function selectRevision(next: number | null) {
    if (!selectedCode || tab === 'executions') return;
    navigateWorkspace(testingWorkspacePath(projectCode, tab, selectedCode, next ?? undefined), { replace: Boolean(itemCode) });
  }
  function saved(code: string, kind: TestingTab) { setEditor(null); setDestination(testingWorkspacePath(projectCode, kind, code)); }
  if (failed === project || failed === list) return <WorkbenchError error={failed.error} retry={failed.refetch} />;
  return <ProjectSyncBoundary retry={retry}>
  <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50"><section className="mx-auto max-w-[1440px] p-4 sm:p-6"><header className="mb-5 flex flex-wrap items-end justify-between gap-4"><div><h1 className="ui-page-title">{t('项目测试')}</h1><p className="ui-page-description">{t('管理用例、测试资料与执行证据，连接需求、代码版本和缺陷。')}</p></div>{canCreate && <button type="button" className="ui-button ui-button-primary" onClick={() => setEditor(route)}>{t(action)}</button>}</header><nav aria-label={t('测试导航')} className="mb-5 flex min-w-0 gap-5 overflow-x-auto border-b border-slate-200">{(['cases', 'assets', 'executions'] as const).map(item => <a key={item} href={testingWorkspacePath(projectCode, item)} aria-current={tab === item ? 'page' : undefined} className={`shrink-0 border-b-2 px-1 py-3 text-sm font-semibold ${tab === item ? 'border-cyan-500 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-900'}`}>{t(item === 'cases' ? '测试用例' : item === 'assets' ? '测试资料' : '执行记录')}</a>)}</nav>{project.error && <TestingError error={project.error} />}{project.isSuccess && !canWrite && <p role="status" className="mb-4 text-sm text-slate-500">{t('当前项目为只读状态，可查阅资料、版本和执行记录。')}</p>}
    {filtered && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-600">
      <span role="status">{list.isPending || query !== search ? t('正在加载…') : itemCode && !listed
        ? t('当前记录不在筛选结果中，仍可查看详情。') : t('匹配 {count} 条记录', { count: rows.length })}</span>
      <button type="button" className="ui-next-action" onClick={clearFilters}>{t('清除筛选并查看全部')}</button>
    </div>}
    <div className="grid items-start gap-5 xl:grid-cols-[300px_minmax(0,1fr)]">
      <DocumentDirectory label={t(directoryLabel)} openLabel={t(directoryLabel)} closeLabel={t('返回测试详情')}
        count={rows.length} filtered={filtered} selected={selectedCode}>
        <header className="shrink-0 space-y-3 border-b border-slate-100 p-4">
          <h2 className="text-sm font-semibold">{t(tabLabel)}<span className="ml-2 font-normal text-slate-500">{rows.length}</span></h2>
          <input type="search" aria-label={t('搜索测试内容')} className="form-control form-control-compact w-full" value={search} onChange={event => setSearch(event.target.value)} placeholder={t('搜索标题、正文或标签')} />
          {tab === 'cases' && <div className="space-y-2">
            <select aria-label={t('按模块筛选')} className="form-control form-control-compact w-full" value={module} onChange={event => setModule(event.target.value)}><option value="">{t('全部模块')}</option>{modules.data?.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}</select>
            <select aria-label={t('按测试方式筛选')} className="form-control form-control-compact w-full" value={method} onChange={event => setMethod(event.target.value)}><option value="">{t('全部测试方式')}</option>{Object.entries(TEST_METHOD_LABELS).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select>
            <input aria-label={t('按套件筛选')} className="form-control form-control-compact w-full" value={suite} onChange={event => setSuite(event.target.value)} placeholder={t('测试套件名称')} />
          </div>}
          {tab === 'assets' && <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
            <select aria-label={t('按资料用途筛选')} className="form-control form-control-compact w-full" value={purpose} onChange={event => setPurpose(event.target.value)}><option value="">{t('全部用途')}</option>{Object.entries(TEST_PURPOSE_LABELS).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select>
            <select aria-label={t('按资料来源筛选')} className="form-control form-control-compact w-full" value={storage} onChange={event => setStorage(event.target.value)}><option value="">{t('全部来源')}</option>{Object.entries(TEST_STORAGE_LABELS).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select>
          </div>}
        </header>
        <div className="scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {list.isPending ? <p role="status" className="p-4 text-sm text-slate-500">{t('正在加载…')}</p> : rows.length ? rows.map(item =>
            <a key={item.code} href={testingWorkspacePath(projectCode, tab, item.code)} aria-current={selectedCode === item.code ? 'page' : undefined}
              className={`mb-2 block rounded-xl border p-3 last:mb-0 ${selectedCode === item.code ? 'border-cyan-200 bg-cyan-50' : 'border-transparent hover:bg-slate-50'}`}>
              <div className="flex flex-wrap justify-between gap-1 break-words text-xs text-slate-500">
                <span className="min-w-0">{'method' in item ? t(TEST_METHOD_LABELS[item.method]) : 'storage_kind' in item ? t(TEST_STORAGE_LABELS[item.storage_kind]) : item.tested_version}</span>
                <span>{'current_revision' in item ? `r${item.current_revision}` : formatDocumentDate(item.created_at)}</span>
              </div>
              <h3 className="mt-2 break-words text-sm font-semibold text-slate-900">{item.title}</h3>
              <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-slate-500">{'summary' in item ? item.summary : item.environment}</p>
              {'counts' in item && <p className="mt-2 text-xs text-slate-600">{t('通过 {pass} · 失败 {fail}', { pass: item.counts.pass, fail: item.counts.fail })}</p>}
            </a>) : <p className="p-5 text-center text-sm leading-6 text-slate-500">{filtered ? t('没有符合筛选条件的记录。') : t(empty)}</p>}
        </div>
      </DocumentDirectory>
      <div className="min-w-0">
        {selectedCode && detail.isPending ? <TestEmpty>{t('正在加载…')}</TestEmpty> : failed === detail || mismatch || invalidRevision ? <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-5"><TestingError error={mismatch ? t('此记录不属于当前项目。') : invalidRevision ? t(tab === 'cases' ? '用例版本必须为正整数。' : '资料版本必须为正整数。') : detail.error} />{invalidRevision && !mismatch
          ? <a className="ui-button ui-button-secondary" href={testingWorkspacePath(projectCode, tab, selectedCode)}>{t('返回当前版本')}</a>
          : <button type="button" className="ui-button ui-button-secondary" onClick={() => void detail.refetch()}>{t('重试')}</button>}</div>
        : tab === 'cases' && selectedCase.data ? <TestCaseReader key={selectedCase.data.code} requestedRevision={requestedRevision} onRevisionChange={selectRevision}
            document={{ ...selectedCase.data, can_edit: canEdit && selectedCase.data.can_edit }}
            onEdit={() => setEditor({ ...route, testCase: selectedCase.data })}
            onRecord={canCreate ? source => {
              if (source.project_code === projectCode && source.code === selectedCode) setEditor({ ...route, execution: source });
            } : undefined} />
        : tab === 'assets' && selectedAsset.data ? <TestAssetReader key={selectedAsset.data.code} requestedRevision={requestedRevision} onRevisionChange={selectRevision} document={{ ...selectedAsset.data, can_edit: canEdit && selectedAsset.data.can_edit }} onEdit={() => setEditor({ ...route, asset: selectedAsset.data })} />
        : tab === 'executions' && selectedExecution.data ? <TestExecutionReader key={selectedExecution.data.code} execution={selectedExecution.data}
            ownerCode={currentPrincipalCode()} projectName={project.data?.code === projectCode ? project.data.name : undefined}
            resultCode={resultCode} canWrite={keepDraft} />
        : <TestEmpty>
          {list.isPending || query !== search ? t('正在加载…') : filtered ? t('没有符合筛选条件的记录。')
            : <>{t(empty)}{canCreate && <span className="mt-1 block">{t(start)}</span>}</>}
        </TestEmpty>}
      </div>
    </div></section>
    {keepEditor && editor?.tab === 'cases' && !editor.execution && <TestCaseEditor projectCode={projectCode} initial={editor.testCase}
      latest={editor.testCase ? selectedCase.data : undefined} onClose={() => setEditor(null)} onSaved={item => saved(item.code, 'cases')} />}
    {keepEditor && editor?.tab === 'assets' && <TestAssetEditor projectCode={projectCode} initial={editor.asset}
      latest={editor.asset ? selectedAsset.data : undefined} onClose={() => setEditor(null)} onSaved={item => saved(item.code, 'assets')} />}
    {keepEditor && editor && (editor.tab === 'executions' || editor.execution) &&
      <TestExecutionEditor projectCode={projectCode} initialCase={editor.execution}
        onClose={() => setEditor(null)} onSaved={item => saved(item.code, 'executions')} />}
  </main>
  </ProjectSyncBoundary>;
}
