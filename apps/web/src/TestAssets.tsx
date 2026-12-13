import { useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DraftChanges } from './DraftChanges';
import { projectReadErrors } from './taskRefresh';
import { createTestAsset, reviseTestAsset, listProjectRepositories, type TestAssetDetail, type TestAssetContent, type TestGit } from './api';
import { useLocale } from './useLocale';
import { t } from './i18n';
import { MarkdownDocument } from './MarkdownDocument';
import { TestAssociations, TestCommitField, TestField, TestFieldHint, TestSelect, TestTags, TestVersionedReader, TestingEditorDialog, TestingError, useTestingMutation, useTestingRevision } from './TestingShared';
import { downloadTestFile, readTestFile, safeTestUrl, describeTestField, testCommitError, testAssetDraft, testAssetFields, TEST_ASSET_FIELDS, testAssetWriteContent, testFilePreview, TEST_PURPOSE_LABELS, TEST_STORAGE_LABELS } from './testing';
import { ProjectRepositoriesDialog } from './ProjectRepositoriesDialog';
import { RequestProjectSetup } from './FeatureSetup';
import { useProjectAccess } from './useProjectAccess';

export function TestAssetContentView({ asset }: { asset: TestAssetContent }) {
  const file = asset.file;
  const url = safeTestUrl(asset.url);
  const preview = testFilePreview(file);
  return <><div className="flex flex-wrap gap-2 text-xs text-slate-600"><span className="rounded bg-cyan-50 px-2 py-1 text-cyan-700">{t(TEST_PURPOSE_LABELS[asset.purpose])}</span><span className="rounded bg-slate-100 px-2 py-1">{t(TEST_STORAGE_LABELS[asset.storage_kind])}</span></div><TestTags tags={asset.tags} />
    {asset.storage_kind === 'url' && (url ? <a href={url} target="_blank" rel="noopener noreferrer" className="block break-all rounded-lg border border-slate-200 p-4 text-sm text-cyan-700 underline underline-offset-2">{url}</a> : <TestingError error={t('链接无效，仅支持 HTTP 或 HTTPS。')} />)}
    {asset.storage_kind === 'file' && file && <section className="min-w-0 rounded-xl border border-slate-200 p-4"><div className="flex flex-wrap items-center justify-between gap-3"><div className="min-w-0"><h3 className="break-all text-sm font-semibold">{file.file_name}</h3><p className="mt-1 text-xs text-slate-500">{file.mime_type} · {(file.size_bytes / 1024).toFixed(1)} KiB</p></div><button type="button" className="ui-button ui-button-secondary" onClick={() => downloadTestFile(file)}>{t('下载文件')}</button></div><p className="mt-3 break-all font-mono text-[11px] text-slate-500">SHA-256: {file.sha256}</p>{/^image\/(png|jpeg|webp|gif)$/.test(file.mime_type) && <img src={`data:${file.mime_type};base64,${file.content_base64}`} alt={file.file_name} className="mx-auto mt-4 max-h-[600px] max-w-full object-contain" />}{preview !== undefined && <details className="mt-3"><summary className="cursor-pointer text-sm font-semibold text-slate-600">{t('查看文件内容')}</summary><pre className="mt-3 max-h-96 overflow-auto rounded-lg bg-slate-950 p-4 text-xs leading-6 text-slate-100"><code>{preview}</code></pre></details>}</section>}
    {asset.storage_kind === 'git' && asset.git && <section className="space-y-3 rounded-xl border border-slate-200 p-4"><h3 className="text-sm font-semibold">{t('Git 引用')}</h3><dl className="grid min-w-0 gap-3 text-sm sm:grid-cols-[100px_minmax(0,1fr)]">{[[t('仓库'), asset.git.repository_code], [t('目录或文件'), asset.git.path || '/'], [t('分支 / Tag'), asset.git.ref || '—'], ['Commit', asset.git.commit || t('执行前需固定 Commit')]].map(([label, value]) => <div key={label} className="contents"><dt className="text-slate-500">{label}</dt><dd className="break-all font-mono text-xs leading-6">{value}</dd></div>)}</dl>{asset.git.command && <div><h4 className="mb-2 text-xs font-semibold">{t('运行命令')}</h4><pre className="overflow-auto rounded-lg bg-slate-950 p-3 text-xs leading-6 text-slate-100"><code>{asset.git.command}</code></pre></div>}{asset.git.setup && <MarkdownDocument content={asset.git.setup} />}<p className="text-xs leading-5 text-slate-500">{t('平台保存引用和说明，脚本由本地 Agent 或 CI 执行。')}</p></section>}
    {asset.content && <MarkdownDocument content={asset.content} />}
  </>;
}
export function TestAssetReader({ document, onEdit, embedded = false, renderNotice, requestedRevision, onRevisionChange }: { document: TestAssetDetail; onEdit: () => void; embedded?: boolean; renderNotice?: (revision: number) => ReactNode; requestedRevision?: number; onRevisionChange?: (revision: number | null) => void }) {
  useLocale();
  return <TestVersionedReader document={document} category="asset" onEdit={onEdit} embedded={embedded} renderNotice={renderNotice} requestedRevision={requestedRevision} onRevisionChange={onRevisionChange} render={view => <TestAssetContentView asset={view} />} />;
}
const emptyGit: TestGit = { repository_code: '', path: '', ref: '', commit: '', command: '', setup: '' };
export function TestAssetEditor({ projectCode, initial, latest = initial, onClose, onSaved }: {
  projectCode: string; initial?: TestAssetDetail; latest?: TestAssetDetail;
  onClose: () => void; onSaved: (document: TestAssetDetail) => Promise<void> | void;
}) {
  useLocale();
  const { base, draft, content, setDraft, tags, setTags, changeSummary, setChangeSummary, valid, newer, dirty, blocked, merge, associations }
    = useTestingRevision<TestAssetContent>(projectCode, initial, latest, testAssetDraft);
  const [fileError, setFileError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState(false);
  const fileSequence = useRef(0);
  const [addingRepository, setAddingRepository] = useState(false);
  const { project, canManage, canWrite, keepManageDraft } = useProjectAccess(projectCode);
  const commitBox = useRef<HTMLInputElement>(null);
  const urlBox = useRef<HTMLInputElement>(null);
  const repositoryBox = useRef<HTMLSelectElement>(null);
  const repositories = useQuery({ queryKey: ['project-repositories', projectCode], queryFn: () => listProjectRepositories(projectCode),
    enabled: Boolean(valid) && draft.storage_kind === 'git' });
  const choices = projectReadErrors([repositories]).failed ? [] : repositories.data?.filter(repo => repo.project_code === projectCode) ?? [];
  const { mutation, conflict, refresh, save } = useTestingMutation({
    projectCode, key: 'test-asset', code: base.code, revision: base.revision, onSaved, onClose,
    input: { content: testAssetWriteContent(content), changeSummary },
    write: ({ content, changeSummary }, revision) => base.code && revision !== undefined
      ? reviseTestAsset(base.code, { ...content, base_revision: revision, change_summary: changeSummary })
      : createTestAsset(projectCode, content),
  });
  if (!valid) return null;
  const set = <K extends keyof TestAssetContent>(key: K, value: TestAssetContent[K]) => setDraft(current => ({ ...current, [key]: value }));
  const gitSet = (key: keyof TestGit, value: string) => set('git', { ...(draft.git ?? emptyGit), [key]: value });
  async function upload(file?: File) {
    if (!file) return;
    const sequence = ++fileSequence.current; setUploading(true); setFileError('');
    try { const payload = await readTestFile(file); if (sequence === fileSequence.current) setDraft(current => ({ ...current, file: payload, title: current.title || file.name })); } catch (error) { if (sequence === fileSequence.current) setFileError(error instanceof Error ? error.message : String(error)); } finally { if (sequence === fileSequence.current) setUploading(false); }
  }
  const gitSource = draft.storage_kind === 'git';
  const context = project.data?.code === projectCode ? project.data : undefined;
  const allowRegistration = context && keepManageDraft && !choices.some(repo => repo.can_manage === false);
  const missingRepository = gitSource && !choices.some(repo => repo.code === draft.git?.repository_code);
  const commitError = gitSource && testCommitError(draft.git?.commit);
  const urlError = draft.storage_kind === 'url' && draft.url && (draft.url.length > 4096
    ? t('资料链接最多 4096 个字符。') : !safeTestUrl(draft.url) ? t('请填写不含账号和密码的 HTTP 或 HTTPS 链接。') : undefined);
  const invalidSource = (draft.storage_kind === 'file' && (!draft.file || Boolean(fileError)))
    || (draft.storage_kind === 'url' && (!draft.url || Boolean(urlError)))
    || (gitSource && (!repositories.isSuccess || missingRepository || Boolean(commitError)));
  const hint = commitError ? <TestFieldHint target={commitBox} action={t('检查 Commit')} />
    : urlError ? <TestFieldHint target={urlBox} action={t('检查资料链接')} message={urlError} />
    : missingRepository && choices.length > 0 && <TestFieldHint target={repositoryBox} action={t('选择项目仓库')} />;
  const editor = <TestingEditorDialog id="test-asset-editor" title={initial ? '编辑测试资料' : '新建测试资料'} hint={hint}
    dirty={dirty || uploading} onClose={onClose} onSubmit={save} pending={mutation.isPending || uploading}
    reads={gitSource ? [...associations, project, repositories] : [...associations]}
    error={(!conflict && mutation.error) || fileError} retryConflict={conflict && !newer ? refresh : undefined}
    submitLabel={initial ? '保存新版本' : '保存测试资料'} disabled={blocked || conflict || invalidSource}>
    {newer && <DraftChanges key={newer.current_revision} revision={newer.current_revision} labels={TEST_ASSET_FIELDS}
      base={testAssetFields(base.values)} draft={testAssetFields(content)} latest={testAssetFields(testAssetDraft(newer))}
      format={describeTestField} onMerge={({ source, ...fields }) => {
        if (uploading) return;
        merge({ ...fields, ...source });
        setFileError('');
        mutation.reset();
      }} />}
    <TestField label={t('标题')}><input autoFocus required className="form-control w-full" value={draft.title} onChange={event => set('title', event.target.value)} /></TestField><TestField label={t('摘要')}><textarea className="form-control w-full" rows={2} value={draft.summary} onChange={event => set('summary', event.target.value)} /></TestField><div className="grid gap-4 sm:grid-cols-2"><TestSelect label={t('资料用途')} value={draft.purpose} values={TEST_PURPOSE_LABELS} onChange={value => set('purpose', value as TestAssetContent['purpose'])} /><TestSelect label={t('资料来源')} value={draft.storage_kind} values={TEST_STORAGE_LABELS} onChange={value => { fileSequence.current++; setUploading(false); setFileError(''); set('storage_kind', value as TestAssetContent['storage_kind']); }} /></div>
    {draft.storage_kind === 'url' && <TestField label={t('URL 链接')}><input type="url" required ref={urlBox} aria-invalid={Boolean(urlError)} className="form-control w-full" value={draft.url ?? ''} onChange={event => set('url', event.target.value)} placeholder="https://" /></TestField>}
    {draft.storage_kind === 'file' && <TestField label={t('上传测试文件')}><input type="file" className="form-control w-full" onChange={event => void upload(event.target.files?.[0])} /><span className="mt-2 block text-xs leading-5 text-slate-500">{t('最大 6 MiB。文件仅存储和下载，不会自动运行。')}{draft.file && <span className="block break-all">{draft.file.file_name} · {(draft.file.size_bytes / 1024).toFixed(1)} KiB</span>}</span></TestField>}
    {draft.storage_kind === 'git' && <div className="space-y-4 rounded-xl border border-slate-200 p-4">
      {choices.length > 0 && <TestField label={t('项目仓库')}>
        <select required ref={repositoryBox} className="form-control w-full" value={draft.git?.repository_code ?? ''}
          onChange={event => gitSet('repository_code', event.target.value)}>
          <option value="">{t('选择仓库')}</option>
          {choices.map(repo => <option key={repo.code} value={repo.code}>
            {repo.name}{repo.status === 'archived' && ' · ' + t('已归档')}
          </option>)}
        </select>
      </TestField>}
      {repositories.isPending && <p className="ui-help" role="status">{t('正在读取代码仓库…')}</p>}
      {repositories.isSuccess && canManage && allowRegistration ? <div className="space-y-2">
        <p className="ui-help">{t(choices.length ? '可使用项目现有仓库，独立测试仓库请先在项目中登记。'
          : '项目尚未登记仓库。可在这里添加，当前资料草稿会保留。')}</p>
        <button className="ui-button ui-button-secondary" type="button" onClick={() => setAddingRepository(true)}>
          {t('新增代码仓库')}
        </button>
      </div> : repositories.isSuccess && !choices.length && context && canWrite &&
        <RequestProjectSetup project={context} purpose="test-repository" refreshing={repositories.isFetching} refresh={() => void repositories.refetch()} />}
      <TestField label={t('目录或文件')}><input className="form-control w-full" value={draft.git?.path ?? ''} onChange={event => gitSet('path', event.target.value)} placeholder="tests/" /></TestField>
      <div className="grid gap-4 sm:grid-cols-2">
        <TestField label={t('分支 / Tag')}><input className="form-control w-full" value={draft.git?.ref ?? ''} onChange={event => gitSet('ref', event.target.value)} /></TestField>
        <TestCommitField inputRef={commitBox} label={t('固定 Commit')} value={draft.git?.commit ?? ''} onChange={value => gitSet('commit', value)} />
      </div>
      <TestField label={t('运行命令')}><textarea className="form-control w-full font-mono" rows={2} value={draft.git?.command ?? ''} onChange={event => gitSet('command', event.target.value)} /></TestField>
      <TestField label={t('依赖与准备说明')}><textarea className="form-control w-full" rows={3} value={draft.git?.setup ?? ''} onChange={event => gitSet('setup', event.target.value)} /></TestField>
    </div>}
    <TestField label={t('Markdown 说明')}><textarea className="form-control w-full font-mono" rows={9} value={draft.content} onChange={event => set('content', event.target.value)} /></TestField><button type="button" className="ui-context-action" aria-expanded={preview} onClick={() => setPreview(!preview)}>{t(preview ? '收起预览' : '预览资料')}</button>{preview && <div className="space-y-4 rounded-xl border border-slate-200 p-4"><TestAssetContentView asset={testAssetWriteContent(draft)} /></div>}<TestField label={t('标签（逗号分隔）')}><input className="form-control w-full" value={tags} onChange={event => setTags(event.target.value)} /></TestField><TestAssociations sources={associations} moduleCode={draft.module_code} requirements={draft.requirement_codes} onModule={value => set('module_code', value)} onRequirements={value => set('requirement_codes', value)} />{initial && <TestField label={t('变更说明')}><input required className="form-control w-full" value={changeSummary} onChange={event => setChangeSummary(event.target.value)} /><span className="mt-1 block text-xs font-normal text-slate-500">{t('基于第 {value0} 版创建新版本，保留已有历史。', { value0: String(base.revision) })}</span></TestField>}</TestingEditorDialog>;
  if (!(addingRepository && gitSource && allowRegistration && context)) return editor;
  return <>{editor}
    <ProjectRepositoriesDialog project={context} retry={!canManage ? () => void project.refetch() : undefined}
      onClose={() => setAddingRepository(false)} onCreated={repository => {
        if (repository.project_code !== projectCode || !repository.code || repository.status !== 'active') return;
        gitSet('repository_code', repository.code);
        setAddingRepository(false);
      }} />
  </>;
}
