import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { createTestExecution, getTestCase, getTestAsset, linkTestResultDefect, listTestCases, listTestAssets, listTasks, listDefects, listFeatures, type TestExecutionDetail, type TestExecutionInput, type TestExecutionResult, type TestExecutionResultInput, type TestResultDefectInput, type TestExecutionAsset } from './api';
import { formatRevisionSummary, t } from './i18n';
import { useLocale } from './useLocale';
import { MarkdownDocument } from './MarkdownDocument';
import { DocumentReaderHeader } from './DocumentReaderHeader';
import { formatDocumentDate } from './DocumentVersionHistory';
import { TestCaseContentView } from './TestCases';
import { TestCommitField, TestField, TestFieldHint, TestSelect, TestingEditorDialog, TestingError, useTestingMutation } from './TestingShared';
import { type ExecutionCase, caseResult, downloadTestFile, safeTestUrl, testCommitError, testReportError, testExperienceDraft, testExecutionDraft, testExecutionFile, testExecutionVersions, TEST_RESULT_LABELS, TEST_STORAGE_LABELS } from './testing';
import { projectReadErrors } from './taskRefresh';
import { sameDraftValue } from './draftFields';
import { QuickFeatureDialog, RequestProjectSetup } from './FeatureSetup';
import { useProjectAccess } from './useProjectAccess';
import { DEFECT_STATUS } from './status';
import { defectWorkspacePath, taskWorkspacePath, testResultWorkspacePath, testingWorkspacePath } from './workspaceRouting';
import { TestExperienceDialog } from './ExperienceReview';
import { experiencePreflight, experiencePreflightKey, type ExperienceDraft } from './experienceApi';
export function TestResultBadge({ status }: { status: keyof typeof TEST_RESULT_LABELS }) { return <span className={`shrink-0 rounded px-2 py-1 text-xs font-semibold ${status === 'pass' ? 'bg-emerald-50 text-emerald-700' : status === 'fail' ? 'bg-rose-50 text-rose-700' : status === 'blocked' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{t(TEST_RESULT_LABELS[status])}</span>; }
export function TestExecutionReader({ execution, canWrite, resultCode, ownerCode = '', projectName }: {
  execution: TestExecutionDetail; canWrite: boolean; resultCode?: string; ownerCode?: string; projectName?: string;
}) {
  useLocale();
  const [link, setLink] = useState<{ project: string; execution: string; result: string } | null>(null);
  const [experienceResult, setExperienceResult] = useState<string>();
  const drafts = useMemo(() => {
    const options = new Map<string, ExperienceDraft>();
    if (ownerCode && canWrite) for (const result of execution.results) {
      const draft = testExperienceDraft(execution, result);
      if (draft) options.set(result.result_code, draft);
    }
    return options;
  }, [canWrite, ownerCode, execution]);
  const preflight = useQuery({
    queryKey: experiencePreflightKey(ownerCode, execution.project_code), retry: false,
    queryFn: ({ signal }) => experiencePreflight(execution.project_code, signal), enabled: drafts.size > 0,
  });
  const allowExperience = preflight.isSuccess && preflight.data.serviceEnabled && preflight.data.allowed;
  const proposal = experienceResult && allowExperience ? drafts.get(experienceResult) : undefined;
  if (experienceResult && !proposal) setExperienceResult(undefined);
  const target = useRef<HTMLElement>(null);
  const focused = resultCode !== undefined && execution.results.some(item => item.result_code === resultCode);
  useEffect(() => {
    if (!focused || !target.current) return;
    target.current.focus({ preventScroll: true });
    target.current.scrollIntoView({ block: 'start' });
  }, [execution.code, resultCode, focused]);
  const defectResult = canWrite && link?.project === execution.project_code && link.execution === execution.code
    ? execution.results.find(item => item.result_code === link.result && item.result === 'fail' && !item.defect_code)
    : undefined;
  if (link && !defectResult) setLink(null);
  const source = execution.source === 'manual' ? t('手工') : execution.source === 'ci' ? t('持续集成') : 'Agent';
  const executor = execution.executor_display_name?.trim() || execution.executor_user_code;
  return <article className="min-w-0 overflow-clip rounded-2xl border border-slate-200 bg-white shadow-sm">
    <DocumentReaderHeader breadcrumb={<span>{t('执行记录')}</span>} title={execution.title}
      summary={`${execution.tested_version} · ${execution.environment}`} actionsLabel={t('测试执行操作')}
      metadata={<><span>{formatDocumentDate(execution.created_at)}</span>
        {executor && <span className="break-words" title={execution.executor_user_code}>{t('执行人 {name}', { name: executor })}</span>}
        <span>{source}</span></>}>
      <span className="text-xs text-slate-500">{t('已保存的执行记录不可修改')}</span>
    </DocumentReaderHeader>
    <div className="min-w-0 space-y-5 p-4 sm:p-6">
      {resultCode !== undefined && !focused && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{t('未找到指定的用例结果，以下为本次执行的全部结果。')}</p>}
      <div className="flex flex-wrap gap-2">
        {Object.entries(execution.counts).map(([status, count]) => <span key={status} className="flex items-center gap-1 text-xs">
          <TestResultBadge status={status as keyof typeof TEST_RESULT_LABELS} />{count}
        </span>)}
      </div>
      {execution.commit_sha && <p className="break-all font-mono text-xs text-slate-500">Commit · {execution.commit_sha}</p>}
      {execution.task_code && <a className="inline-block break-all text-sm text-cyan-700 underline"
        href={taskWorkspacePath(execution.project_code, execution.task_code)}>{t('关联任务')} · {execution.task_code}</a>}
      {execution.notes_markdown && <MarkdownDocument content={execution.notes_markdown} />}
      {execution.assets.length > 0 && <section>
        <h3 className="mb-3 text-sm font-semibold">{t('本次使用的资料版本')}</h3>
        <div className="space-y-2">{execution.assets.map(asset =>
          <TestExecutionAssetSnapshot key={asset.asset_code} asset={asset} projectCode={execution.project_code} />)}
        </div>
      </section>}
      {execution.results.map(result => {
        const selected = focused && result.result_code === resultCode;
        return <section key={result.result_code} ref={selected ? target : undefined} tabIndex={selected ? -1 : undefined}
          aria-current={selected || undefined} aria-label={result.snapshot.title}
          className={`min-w-0 scroll-mt-52 space-y-4 rounded-xl border p-4 sm:scroll-mt-44 ${selected ? 'border-cyan-300 ring-2 ring-cyan-100' : 'border-slate-200'}`}>
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h3 className="break-words text-base font-semibold">{result.snapshot.title}</h3>
              <a href={testingWorkspacePath(execution.project_code, 'cases', result.case_code, result.case_revision)}
                className="mt-1 inline-block break-all text-xs text-cyan-700 underline">{t('打开用例 r{revision}', { revision: result.case_revision })} · {result.case_code}</a>
            </div>
            <TestResultBadge status={result.result} />
          </header>
          {result.is_outdated && <p className="rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-800">{t('用例已有新版本，本次结果仍对应执行时的历史版本。')}</p>}
            {result.actual_result && <div><h4 className="mb-2 text-xs font-semibold text-slate-600">{t('实际结果')}</h4><p className="whitespace-pre-wrap break-words text-sm leading-6">{result.actual_result}</p></div>}
            {result.notes && <p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-600">{result.notes}</p>}
            {result.report_urls.length > 0 && <ul className="space-y-2">{result.report_urls.map((url, index) => safeTestUrl(url) ? <li key={index}><a href={safeTestUrl(url)} target="_blank" rel="noopener noreferrer" className="break-all text-sm text-cyan-700 underline">{url}</a></li> : <li key={index} className="break-all text-sm">{url}</li>)}</ul>}
          <p className="ui-meta break-all">{t('结果编号')} · <code className="select-all">{result.result_code}</code></p>
          <details>
            <summary className="cursor-pointer text-xs font-semibold text-cyan-700">{t('查看执行时的用例')}</summary>
            <div className="mt-4 space-y-4"><TestCaseContentView testCase={result.snapshot} projectCode={execution.project_code} showAssetLinks={false} /></div>
          </details>
          {result.defect_code
            ? <a className="inline-block break-all text-xs text-cyan-700 underline" href={defectWorkspacePath(execution.project_code, result.defect_code)}>{t('关联缺陷')} · {result.defect_code}</a>
            : result.result === 'fail' && canWrite && <button type="button" className="ui-button ui-button-secondary"
                onClick={() => setLink({ project: execution.project_code, execution: execution.code, result: result.result_code })}>{t('创建或关联缺陷')}</button>}
          {allowExperience && drafts.has(result.result_code) &&
            <button type="button" className="ui-button ui-button-secondary" onClick={() => setExperienceResult(result.result_code)}>
              {t('整理为项目经验')}
            </button>}
        </section>;
      })}
      <p className="text-xs leading-5 text-slate-500">{t('测试结果记录不自动验收或关闭任务。')}</p>
    </div>
    {defectResult && <TestResultDefectEditor execution={execution} result={defectResult} onClose={() => setLink(null)} />}
    {experienceResult && proposal && <TestExperienceDialog key={ownerCode + ':' + execution.project_code + ':' + experienceResult}
      location={{ ownerCode, projectCode: execution.project_code, scope: 'project' }} projectName={projectName} draft={proposal}
      returnPath={testResultWorkspacePath(execution.project_code, execution.code, experienceResult)}
      onClose={() => setExperienceResult(undefined)} />}
  </article>;
}
export function TestExecutionAssetSnapshot({ asset, projectCode }: { asset: TestExecutionAsset; projectCode?: string }) {
  const download = useMutation({ mutationFn: async () => {
    const detail = await getTestAsset(asset.asset_code);
    const file = testExecutionFile(asset, detail, projectCode);
    if (!file) throw new Error(t('无法读取执行时的文件版本，请重试。'));
    downloadTestFile(file);
  } });
  return <details className="rounded-lg border border-slate-200 p-3"><summary className="cursor-pointer break-words text-sm">{asset.snapshot.title} · r{asset.revision}</summary><div className="mt-3 space-y-3 text-sm"><p className="break-all text-xs text-slate-500">{projectCode ? <a className="text-cyan-700 underline" href={testingWorkspacePath(projectCode, 'assets', asset.asset_code, asset.revision)}>{t('打开资料 r{revision}', { revision: asset.revision })} · {asset.asset_code}</a> : asset.asset_code} · {t(TEST_STORAGE_LABELS[asset.snapshot.storage_kind])}</p>{asset.snapshot.git && <div><p className="mb-2 break-all text-xs text-slate-500">{asset.snapshot.git.remote_url}</p><pre className="overflow-auto rounded bg-slate-50 p-3 text-xs leading-6">{asset.snapshot.git.repository_code}{'\n'}{asset.snapshot.git.path}{'\n'}Commit: {asset.snapshot.git.commit}{'\n'}{asset.snapshot.git.command}</pre></div>}{asset.snapshot.file && <div><p className="break-all text-xs">{asset.snapshot.file.file_name} · SHA-256 {asset.snapshot.file.sha256}</p><button type="button" disabled={download.isPending} className="ui-button ui-button-secondary mt-2" onClick={() => download.mutate()}>{t(download.isPending ? '正在下载…' : '下载执行时的文件')}</button><TestingError error={download.error} /></div>}{safeTestUrl(asset.snapshot.url) && <a href={safeTestUrl(asset.snapshot.url)} target="_blank" rel="noopener noreferrer" className="block break-all text-cyan-700 underline">{asset.snapshot.url}</a>}{asset.snapshot.content && <MarkdownDocument content={asset.snapshot.content} />}</div></details>;
}
export function TestExecutionEditor({ projectCode, initialCase, onClose, onSaved }: {
  projectCode: string; initialCase?: ExecutionCase; onClose: () => void;
  onSaved: (execution: TestExecutionDetail) => Promise<void> | void;
}) {
  useLocale();
  const [initial] = useState(() => testExecutionDraft(initialCase?.project_code === projectCode ? initialCase : undefined));
  const [draft, setDraft] = useState(initial);
  const [caseSearch, setCaseSearch] = useState('');
  const cases = useQuery({ queryKey: ['test-cases', projectCode], queryFn: () => listTestCases(projectCode) });
  const assets = useQuery({ queryKey: ['test-assets', projectCode], queryFn: () => listTestAssets(projectCode) });
  const tasks = useQuery({ queryKey: ['tasks', projectCode], queryFn: () => listTasks('', projectCode) });
  const caseDetails = useQueries({ queries: draft.results.map(result => ({ queryKey: ['test-case', result.case_code], queryFn: () => getTestCase(result.case_code) })) });
  const assetDetails = useQueries({ queries: (draft.asset_refs ?? []).map(ref => ({ queryKey: ['test-asset', ref.asset_code], queryFn: () => getTestAsset(ref.asset_code) })) });
  const availableCases = projectReadErrors([cases]).failed ? [] : cases.data?.filter(item => item.project_code === projectCode);
  const availableAssets = projectReadErrors([assets]).failed ? [] : assets.data?.filter(item => item.project_code === projectCode);
  const availableTasks = projectReadErrors([tasks]).failed ? [] : tasks.data;
  const { mutation, save } = useTestingMutation({
    projectCode, key: 'test-execution', onSaved, onClose,
    input: draft,
    refreshReferences: () => [...caseDetails, ...assetDetails].forEach(read => void read.refetch()),
    write: draft => createTestExecution(projectCode, {
      ...draft, results: draft.results.map(result => ({
        ...result, report_urls: (result.report_urls ?? []).map(url => url.trim()).filter(Boolean),
      })),
    }),
  });
  const set = <K extends keyof TestExecutionInput>(key: K, value: TestExecutionInput[K]) => setDraft(current => ({ ...current, [key]: value }));
  const resultSet = (code: string, patch: Partial<TestExecutionResultInput>) => set('results', draft.results.map(result => result.case_code === code ? { ...result, ...patch } : result));
  function toggleCase(code: string, selected: boolean) {
    const item = availableCases?.find(testCase => testCase.code === code);
    if (!item) return;
    setDraft(current => ({
      ...current,
      results: selected ? [...current.results, caseResult(code, item.current_revision)]
        : current.results.filter(result => result.case_code !== code),
    }));
  }
  const pendingDetails = caseDetails.some(item => !item.isSuccess) || assetDetails.some(item => !item.isSuccess);
  const selectedCases = caseDetails.map((query, index) => !projectReadErrors([query]).failed && query.data?.project_code === projectCode
    && query.data.code === draft.results[index]?.case_code ? query.data : undefined);
  const selectedAssets = assetDetails.map((query, index) => !projectReadErrors([query]).failed && query.data?.project_code === projectCode
    && query.data.code === draft.asset_refs?.[index]?.asset_code ? query.data : undefined);
  const missingBox = useRef<HTMLInputElement>(null);
  const commitBox = useRef<HTMLInputElement>(null);
  const assetBox = useRef<HTMLSelectElement>(null);
  const reportBox = useRef<HTMLTextAreaElement>(null);
  const { snapshots, assetSnapshots, requiredAssets, missing, issue, commitRequired, mustPin } =
    testExecutionVersions(draft, selectedCases, selectedAssets);
  const indices = new Map(draft.results.map((result, index) => [result.case_code, index]));
  const assetIndices = new Map(draft.asset_refs?.map((ref, index) => [ref.asset_code, index]));
  const search = caseSearch.trim().toLowerCase();
  const options = availableCases?.flatMap(item => {
    const index = indices.get(item.code) ?? -1;
    const version = snapshots[index] ?? item;
    if (![version.title, version.suite, ...version.tags, item.title].join(' ').toLowerCase().includes(search)) return [];
    return [{ code: item.code, selected: index >= 0, title: version.title, revision: draft.results[index]?.case_revision ?? item.current_revision }];
  });
  const chooseVersion = !pendingDetails && missing && availableAssets?.some(asset => asset.code === missing);
  const enterCommit = !pendingDetails && !missing && commitRequired && !draft.commit_sha;
  const commitError = testCommitError(draft.commit_sha);
  const reportErrors = draft.results.map(result => testReportError(result.report_urls));
  const firstInvalidReport = reportErrors.findIndex(Boolean);
  const unpinned = mustPin ? assetSnapshots.findIndex(asset => asset?.git && !asset.git.commit) : -1;
  const versionHint = !pendingDetails && issue && (chooseVersion || (!missing && (mustPin || enterCommit)));
  const versionError = pendingDetails || versionHint ? undefined
    : missing && assets.isSuccess ? t('所需资料不在当前项目列表中，请核对用例版本。') : issue;
  const hint = commitError ? <TestFieldHint target={commitBox} action={t('检查 Commit')} />
    : firstInvalidReport >= 0 ? <TestFieldHint target={reportBox} action={t('检查报告链接')} />
    : versionHint && <TestFieldHint message={issue} target={chooseVersion ? missingBox : mustPin ? assetBox : commitBox}
      action={t(chooseVersion ? '选择资料版本' : mustPin ? '查看未固定的资料' : '填写实际 Commit')} />;
  return <TestingEditorDialog id="test-execution-editor" title={t('记录测试执行')} onClose={onClose} onSubmit={save}
    description={t('保存后不可修改。请选择实际执行的用例及资料版本，并记录真实环境和代码版本。')}
    pending={mutation.isPending} dirty={!sameDraftValue(draft, initial)}
    reads={[cases, assets, tasks, ...caseDetails, ...assetDetails]} error={mutation.error || versionError} hint={hint}
    submitLabel={t('保存执行记录')} disabled={!draft.title.trim() || !draft.environment.trim() || !draft.tested_version.trim()
      || !draft.results.length || pendingDetails || Boolean(issue || commitError) || firstInvalidReport >= 0}>
    <TestField label={t('执行标题')}><input autoFocus required className="form-control w-full" value={draft.title} onChange={event => set('title', event.target.value)} /></TestField>
    <TestField label={t('测试环境')}><textarea required rows={2} className="form-control w-full" value={draft.environment} onChange={event => set('environment', event.target.value)} placeholder={t('环境地址、浏览器、系统和配置版本')} /></TestField>
    <div className="grid gap-4 sm:grid-cols-2">
      <TestField label={t('被测版本 / Build')}><input required className="form-control w-full" value={draft.tested_version} onChange={event => set('tested_version', event.target.value)} /></TestField>
      <TestCommitField label={t('实际 Commit')} value={draft.commit_sha ?? ''} inputRef={commitBox} required={commitRequired}
        onChange={value => set('commit_sha', value)} />
    </div>
    <TestField label={t('关联任务')}><select className="form-control w-full" value={draft.task_code ?? ''} onChange={event => set('task_code', event.target.value || null)}><option value="">{t('不关联任务')}</option>{availableTasks?.map(task => <option key={task.code} value={task.code}>{task.title}</option>)}</select></TestField>
    <fieldset><legend className="ui-field-label">{t('选择测试用例')}</legend>
      <input type="search" aria-label={t('筛选测试用例')} className="form-control mt-2 w-full" value={caseSearch}
        onChange={event => setCaseSearch(event.target.value)} placeholder={t('搜索标题、套件或标签')} />
      <div className="mt-2 max-h-44 space-y-2 overflow-y-auto rounded-lg border border-slate-200 p-3">
        {options?.map(item => <label key={item.code} className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={item.selected} onChange={event => toggleCase(item.code, event.target.checked)} />
          <span className="min-w-0 break-words">{item.title} · r{item.revision}</span>
        </label>)}
        {cases.isPending && <p role="status" className="text-xs text-slate-500">{t('正在加载…')}</p>}
        {cases.isSuccess && !options?.length && <p className="text-xs text-slate-500">
          {availableCases?.length ? t('没有符合筛选条件的记录。') : t('请先创建测试用例。')}
        </p>}
      </div>
    </fieldset>
    {draft.results.map((result, index) => {
      const detail = selectedCases[index];
      const snapshot = snapshots[index];
      const reportError = reportErrors[index];
      return <section key={result.case_code} className="space-y-3 rounded-xl border border-slate-200 p-4">
        <h3 className="text-sm font-semibold">{snapshot?.title ?? detail?.title ?? result.case_code}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <TestField label={t('执行的用例版本')}>
            <select className="form-control w-full" value={result.case_revision}
              onChange={event => resultSet(result.case_code, { case_revision: Number(event.target.value) })}>
              {detail?.revisions.map(revision => <option key={revision.revision} value={revision.revision}>
                r{revision.revision} · {formatRevisionSummary(revision)}
              </option>)}
            </select>
          </TestField>
          <TestSelect label={t('执行结果')} value={result.result} values={TEST_RESULT_LABELS}
            onChange={value => resultSet(result.case_code, { result: value as TestExecutionResultInput['result'] })} />
        </div>
        {snapshot && <details>
          <summary className="cursor-pointer text-xs text-cyan-700">{t('查看选定版本的步骤')}</summary>
          <ol className="mt-2 list-inside list-decimal space-y-2 text-sm leading-6">
            {snapshot.steps.map((step, stepIndex) => <li key={stepIndex}>{step.action}
              <p className="text-slate-500">{t('预期结果')}：{step.expected}</p>
            </li>)}
          </ol>
        </details>}
        <TestField label={t('实际结果')}>
          <textarea className="form-control w-full" rows={2} value={result.actual_result ?? ''}
            onChange={event => resultSet(result.case_code, { actual_result: event.target.value })} />
        </TestField>
        <TestField label={t('结果备注')}>
          <textarea className="form-control w-full" rows={2} value={result.notes ?? ''}
            onChange={event => resultSet(result.case_code, { notes: event.target.value })} />
        </TestField>
        <TestField label={t('报告 / 截图链接（每行一个）')}>
          <textarea className="form-control w-full" rows={2} value={(result.report_urls ?? []).join('\n')}
            aria-label={t('报告 / 截图链接（每行一个）')} aria-invalid={Boolean(reportError)}
            ref={index === firstInvalidReport ? reportBox : undefined}
            onChange={event => resultSet(result.case_code, { report_urls: event.target.value.split('\n') })} />
          {reportError && <span role="status" className="mt-1 block text-xs font-normal leading-5 text-rose-700">{reportError}</span>}
        </TestField>
      </section>;
    })}
    <fieldset>
      <legend className="ui-field-label">{t('本次使用的测试资料与报告')}</legend>
      <p className="mt-1 text-xs leading-5 text-slate-500">{t('Git 资料须固定实际 Commit；多仓库请分别在资料版本中填写。')}</p>
      <div className="mt-2 max-h-52 space-y-3 overflow-y-auto rounded-lg border border-slate-200 p-3">
        {availableAssets?.map(asset => {
          const index = assetIndices.get(asset.code) ?? -1;
          const ref = draft.asset_refs?.[index];
          const git = assetSnapshots[index]?.git;
          return <div key={asset.code}>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" ref={missing === asset.code ? missingBox : undefined} className="mt-1"
                checked={Boolean(ref)} onChange={event => set('asset_refs', event.target.checked
                  ? [...(draft.asset_refs ?? []), { asset_code: asset.code, revision: asset.current_revision }]
                  : (draft.asset_refs ?? []).filter(item => item.asset_code !== asset.code))} />
              <span className="min-w-0 break-words">{asset.title}</span>
              {requiredAssets.has(asset.code) && <span className="shrink-0 rounded bg-cyan-50 px-2 py-0.5 text-xs text-cyan-800">{t('用例所需')}</span>}
            </label>
            {ref && <select ref={index === unpinned ? assetBox : undefined} aria-label={t('资料版本：{title}', { title: asset.title })} className="form-control mt-2 w-full"
              value={ref.revision} onChange={event => set('asset_refs', (draft.asset_refs ?? []).map(item =>
                item.asset_code === asset.code ? { ...item, revision: Number(event.target.value) } : item))}>
              {selectedAssets[index]?.revisions.map(revision => <option key={revision.revision} value={revision.revision}>
                r{revision.revision} · {formatRevisionSummary(revision)}
              </option>)}
            </select>}
            {git && !git.commit && <p className={mustPin ? 'mt-1 text-xs leading-5 text-rose-700' : 'ui-help mt-1'}>
              {mustPin ? t('此版本未固定 Commit，请改选已固定的版本。') : t('此资料将使用本次执行的实际 Commit。')}
            </p>}
          </div>;
        })}
        {assets.isSuccess && !availableAssets?.length && <p className="ui-help">{t('暂无测试资料。')}</p>}
      </div>
    </fieldset>
    <TestField label={t('执行说明')}><textarea className="form-control w-full" rows={4} value={draft.notes_markdown ?? ''} onChange={event => set('notes_markdown', event.target.value)} /></TestField>
  </TestingEditorDialog>;
}
function terminalDefect(status: string) {
  return status === 'closed' || status === 'rejected';
}

function TestResultDefectEditor({ execution, result, onClose }: {
  execution: TestExecutionDetail; result: TestExecutionResult; onClose: () => void;
}) {
  const [mode, setMode] = useState('new');
  const [initial] = useState<TestResultDefectInput>(() => ({ title: result.snapshot.title, severity: 'medium' }));
  const [draft, setDraft] = useState(initial);
  const [addingFeature, setAddingFeature] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const projectCode = execution.project_code;
  const { project, canManage, keepManageDraft, canWrite } = useProjectAccess(projectCode);
  const defects = useQuery({ queryKey: ['defects', projectCode], queryFn: () => listDefects('', projectCode), enabled: mode === 'existing' });
  const features = useQuery({ queryKey: ['features', projectCode], queryFn: () => listFeatures(projectCode), enabled: mode === 'new' });
  const availableFeatures = projectReadErrors([features]).failed ? [] :
    features.data?.filter(item => item.project_code === projectCode && item.status !== 'archived') ?? [];
  const availableDefects = projectReadErrors([defects]).failed ? [] : defects.data ?? [];
  const selected = availableDefects.find(item => item.code === draft.defect_code);
  const terminal = selected && terminalDefect(selected.status);
  const source = mode === 'new' ? features : defects;
  const { mutation, save } = useTestingMutation({
    projectCode, key: 'test-execution', code: execution.code, onSaved: onClose, onClose,
    input: mode === 'new' ? { title: draft.title, feature_code: draft.feature_code, severity: draft.severity }
      : { defect_code: draft.defect_code, expected_defect_status: draft.expected_defect_status },
    write: input => linkTestResultDefect(execution.code, result.result_code, input),
    refreshReferences: () => {
      if (mode === 'new') void features.refetch();
      setDraft(current => ({ ...current, defect_code: undefined, expected_defect_status: undefined, feature_code: undefined }));
      setConfirmed(false);
    },
  });
  const changed = draft.defect_code && selected?.status !== draft.expected_defect_status;
  const feature = availableFeatures.find(item => item.code === draft.feature_code);
  const disabled = !canWrite || !source.isSuccess || (mode === 'new' ? !draft.title?.trim() || !feature
    : !selected || !!changed || (!!terminal && !confirmed));
  const context = project.data?.code === projectCode ? project.data : undefined;
  if (addingFeature && !keepManageDraft) setAddingFeature(false);
  if (addingFeature && keepManageDraft && context) {
    return <QuickFeatureDialog project={context} purpose="test-failure" onClose={() => setAddingFeature(false)}
      onCreated={created => {
        if (created.project_code === projectCode) setDraft(current => ({ ...current, feature_code: created.code }));
        mutation.reset();
        setAddingFeature(false);
      }} />;
  }
  function selectDefect(code: string) {
    const item = availableDefects.find(row => row.code === code);
    setDraft(current => ({ ...current, defect_code: item?.code, expected_defect_status: item?.status }));
    mutation.reset();
    setConfirmed(false);
  }
  const choices = [...availableDefects].sort((a, b) => Number(terminalDefect(a.status)) - Number(terminalDefect(b.status)));
  return <TestingEditorDialog id="test-result-defect" title={t('创建或关联缺陷')} onClose={onClose} onSubmit={save}
    description={mode === 'new' ? '复现步骤、实际结果、被测版本与证据将从本次执行记录自动带入。' : '关联后无法更换缺陷。请核对编号、状态和发现版本。'}
    dirty={mode !== 'new' || !sameDraftValue(draft, initial)} reads={[source]} pending={mutation.isPending}
    error={mutation.error} disabled={disabled} submitLabel={mode === 'new' ? '创建缺陷' : '确认关联'}>
    <TestSelect label={t('处理方式')} value={mode} values={{ new: '创建缺陷', existing: '关联已有缺陷' }}
      onChange={value => { setMode(value); setConfirmed(false); mutation.reset(); }} />
    {mode === 'new' ? <>
      <TestField label={t('缺陷标题')}><input required className="form-control w-full" value={draft.title ?? ''}
        onChange={event => setDraft({ ...draft, title: event.target.value })} /></TestField>
      {features.isSuccess && !availableFeatures.length && context
        ? <section className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          {canManage ? <>
            <p className="text-sm text-slate-600">{t('缺陷需要关联一个功能')}</p>
            <button type="button" className="ui-button ui-button-secondary" onClick={() => setAddingFeature(true)}>{t('添加功能并继续')}</button>
          </> : <RequestProjectSetup project={context} purpose="defect" refreshing={features.isFetching} refresh={() => void features.refetch()} />}
        </section> : <>
          <TestSelect label={t('关联功能')} value={feature?.code ?? ''} translateOptions={false}
            values={Object.fromEntries(availableFeatures.map(item => [item.code, item.title]))} empty={t('选择功能')}
            onChange={value => { mutation.reset(); setDraft({ ...draft, feature_code: value }); }} />
          {features.isSuccess && draft.feature_code && !feature && <p role="status" className="ui-help">{t('原功能已不可用，请重新选择。')}</p>}
        </>}
      <TestSelect label={t('严重程度')} value={draft.severity ?? 'medium'} values={{ low: '低', medium: '中', high: '高', critical: '紧急' }}
        onChange={value => setDraft({ ...draft, severity: value as TestResultDefectInput['severity'] })} />
    </> : defects.isSuccess && !choices.length
      ? <div className="space-y-2">
        <p role="status" className="ui-help">{t('还没有可以关联的缺陷。可切换到创建缺陷，或刷新列表。')}</p>
        <button type="button" className="ui-button ui-button-secondary" disabled={defects.isFetching} onClick={() => void defects.refetch()}>{t('刷新列表')}</button>
      </div> : <>
        <TestSelect label={t('关联缺陷')} value={changed ? '' : selected?.code ?? ''} translateOptions={false}
          values={Object.fromEntries(choices.map(item => [item.code,
            [t(DEFECT_STATUS[item.status]?.label ?? item.status), item.title, item.found_in, item.code].filter(Boolean).join(' · ')]))}
          empty={t('选择缺陷')} onChange={selectDefect} />
        {changed && <p role="alert" className="text-sm text-amber-800">{t('缺陷状态已变化，请重新选择并核对后再关联。')}</p>}
        {!changed && selected && <p className="break-words text-sm text-slate-600">
          {selected.code} · {t(DEFECT_STATUS[selected.status]?.label ?? selected.status)} · {selected.title}
          {selected.found_in && <span className="mt-1 block">{t('发现版本 / 环境')} · {selected.found_in}</span>}
        </p>}
        {!changed && terminal && <label className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm leading-6 text-amber-900">
          <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} className="mt-1" />
          {t('已确认仅补充历史记录，关联不会重新打开此缺陷。')}
        </label>}
      </>}
  </TestingEditorDialog>;
}
