import { useProjectAccess } from './useProjectAccess';
import { DocumentDirectory } from './DocumentDirectory';
import { projectReadErrors, ProjectFormControls, ProjectSyncBoundary, transientTaskError, useProjectReadPaused } from './taskRefresh';
import { WorkbenchError } from './WorkspaceFeedback';
import { useDraftGuard } from './useDraftGuard';
import { DialogLayer } from './DialogLayer';
import { DraftChanges } from './DraftChanges';
import { ApiError } from './apiError';
import { useLocale } from './useLocale';
import { t } from './i18n.ts';
import { useDeferredValue, useEffect, useRef, useState, type Ref, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  createArchitectureDocument, getArchitectureDocument, listArchitectureDocuments, reviseArchitectureDocument,
  type ArchitectureContentKind, type ArchitectureDocumentDetail, type ArchitectureDocumentInput, type ArchitectureDocumentRevision,
  type ArchitectureDocumentRevisionInput, type ArchitectureDocumentSummary,
} from './api';
import { MarkdownDocument } from './MarkdownDocument';
import { DocumentVersionContent, DocumentVersionHistory, formatDocumentDate } from './DocumentVersionHistory';
import { DocumentReaderHeader } from './DocumentReaderHeader';
import { MermaidDiagram } from './MermaidDiagram';
import { DrawioDiagram } from './DrawioDiagram';
import { DrawioEditor } from './DrawioEditor';
import { navigateWorkspace } from './workspaceNavigation';
import { projectHomeWorkspacePath } from './workspaceRouting';
import {
  ARCHITECTURE_KIND_LABEL, architectureTemplate, architectureDraft, architectureSourceFile,
  architectureWriteInput, importArchitectureSource, isArchitectureRevisionConflict, updateArchitectureSource,
  validateArchitectureDraft, type ArchitectureDraft,
} from './architectureDocuments';

type ArchitectureView = Pick<ArchitectureDocumentRevision, 'title' | 'summary' | 'content_kind' | 'source_content' | 'preview_svg' | 'notes_markdown'>;

function downloadFile(file: { filename: string; blob: Blob }) {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ArchitecturePreview({ document: view }: { document: ArchitectureView }) {
  if (!view.source_content.trim()) return <p className="p-8 text-center text-sm text-slate-400">{t("添加图源后即可预览。")}</p>;
  if (view.content_kind === 'mermaid') return <MermaidDiagram source={view.source_content} title={view.title || t('架构图')} />;
  if (view.content_kind === 'drawio') return <DrawioDiagram source={view.source_content} previewSvg={view.preview_svg} title={view.title || t('架构图')} />;
  if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(view.source_content)) return <p role="alert" className="p-5 text-sm text-rose-700">{t("图片格式不受支持。")}</p>;
  return <div className="overflow-auto p-4"><img src={view.source_content} alt={view.title || t('架构图')} className="mx-auto max-h-[680px] max-w-full object-contain" /></div>;
}

export function ArchitectureDocumentReader({ document, onEdit, embedded = false, renderNotice }: { document: ArchitectureDocumentDetail; onEdit: () => void; embedded?: boolean; renderNotice?: (revision: number) => ReactNode }) {
  useLocale();
  const [revision, setRevision] = useState<number | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const [exportError, setExportError] = useState('');
  function closeHistory() {
    setHistoryOpen(false);
    historyToggleRef.current?.focus();
  }
  function selectVersion(value: number | null) {
    setExportError('');
    setRevision(value);
  }
  function renderVersion(historical?: ArchitectureDocumentRevision) {
    const viewed: ArchitectureView = historical ?? document;
    const viewedRevision = historical?.revision ?? document.current_revision;
    return <div className="min-w-0">
      <ArchitectureDocumentHeader document={document} historical={historical} historyOpen={historyOpen} historyToggleRef={historyToggleRef} notice={renderNotice?.(viewedRevision)}
        onToggleHistory={() => setHistoryOpen(open => !open)} onReturnCurrent={() => selectVersion(null)} onEdit={onEdit}
        onDownload={() => { try { downloadFile(architectureSourceFile(viewed.content_kind, viewed.source_content, viewed.title, viewedRevision)); setExportError(''); } catch (error) { setExportError(error instanceof Error ? error.message : String(error)); } }} />
      {exportError && <div className="px-5 pt-4 sm:px-6"><ArchitectureError error={exportError} /></div>}
      <div className="min-w-0 overflow-hidden p-3 sm:p-5"><ArchitecturePreview document={viewed} /></div>
      {viewed.notes_markdown.trim() && <section aria-label={t("架构说明")} className="border-t border-slate-100 p-5 sm:p-6"><h3 className="mb-4 text-sm font-semibold text-slate-800">{t("架构说明")}</h3><MarkdownDocument content={viewed.notes_markdown} /></section>}
      {viewed.content_kind !== 'image' && <details className="border-t border-slate-100 p-5 sm:p-6"><summary className="cursor-pointer text-sm font-semibold text-slate-600">{t("查看图源")}</summary><pre className="mt-3 max-h-[360px] overflow-auto rounded-xl bg-slate-950 p-4 text-xs leading-6 text-slate-100"><code>{viewed.source_content}</code></pre></details>}
    </div>;
  }
  return <article className={`relative grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-clip bg-white ${embedded ? '' : 'rounded-2xl border border-slate-200 shadow-sm'} ${historyOpen ? 'xl:grid-cols-[minmax(0,1fr)_240px]' : ''}`} onKeyDown={(event) => { if (historyOpen && event.key === 'Escape') { event.stopPropagation(); closeHistory(); } }}>
    {revision === null ? renderVersion() : <DocumentVersionContent kind="architecture" document={document}
      revision={revision} onReturn={() => selectVersion(null)}>{renderVersion}</DocumentVersionContent>}
    {historyOpen && <DocumentVersionHistory id="architecture-version-history" document={document} viewRevision={revision} onSelect={selectVersion} onClose={closeHistory} />}
  </article>;
}

export function ArchitectureDocumentHeader({ document, historical, historyOpen, historyToggleRef, onToggleHistory, onReturnCurrent, onEdit, onDownload, notice }: {
  document: ArchitectureDocumentDetail;
  historical?: ArchitectureDocumentRevision;
  historyOpen: boolean;
  historyToggleRef?: Ref<HTMLButtonElement>;
  onToggleHistory: () => void;
  onReturnCurrent: () => void;
  onEdit: () => void;
  onDownload: () => void;
  notice?: ReactNode;
}) {
  const viewed = historical ?? document;
  const isHistorical = Boolean(historical && historical.revision !== document.current_revision);
  return <DocumentReaderHeader title={viewed.title} summary={viewed.summary} actionsLabel={t("架构文档操作")}
    breadcrumb={<><span className="truncate">{t("架构设计")}</span><span>/</span><span className="shrink-0 rounded bg-cyan-100 px-1.5 py-0.5 font-semibold text-cyan-700">diagram</span></>}
    metadata={<><span>{t('第 {version} 版', { version: historical?.revision ?? document.current_revision })} · {formatDocumentDate(historical?.created_at ?? document.updated_at)}</span><span>{t(ARCHITECTURE_KIND_LABEL[viewed.content_kind])}</span><code className="break-all">{document.document_code}</code></>}
    notice={<>{isHistorical && <p role="status" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-800">{t("正在查看历史版本 r{revision}，图源、预览与说明均来自该版本。", { revision: historical?.revision ?? 0 })}</p>}{notice}</>}>
    <button type="button" className="ui-button ui-button-secondary" onClick={onDownload}>{t("下载图源")}</button>
    {isHistorical ? <button type="button" onClick={onReturnCurrent} className="ui-button ui-button-secondary min-w-28 justify-center">{t("返回当前版本")}</button> : document.can_edit && <button type="button" onClick={onEdit} className="ui-button ui-button-secondary min-w-28 justify-center">{t("编辑当前版本")}</button>}
    <button ref={historyToggleRef} type="button" onClick={onToggleHistory} aria-expanded={historyOpen} aria-controls="architecture-version-history" className="ui-button ui-button-secondary" title={historyOpen ? t('收起版本记录') : t('展开版本记录')}>{t("版本记录")}</button>
  </DocumentReaderHeader>;
}

export function ArchitectureWorkbench({ projectCode, documentCode }: { projectCode: string; documentCode?: string }) {
  useLocale();
  const [search, setSearch] = useState('');
  const [editor, setEditor] = useState<{ projectCode: string; routeCode?: string; document?: ArchitectureDocumentDetail } | null>(null);
  const [notice, setNotice] = useState<{ projectCode: string; title: string; revision: number } | null>(null);
  const { project: projectQuery, canWrite, keepWriteDraft } = useProjectAccess(projectCode);
  const projectArchived = projectQuery.data?.status === 'archived';
  const libraryQuery = useQuery({ queryKey: ['architecture-documents', projectCode], queryFn: () => listArchitectureDocuments(projectCode) });
  const documents = libraryQuery.data?.filter(item => item.project_code === projectCode) ?? [];
  const filtered = filterArchitectureDocuments(documents, search);
  // Refreshing the directory must not redirect an open edit to a newly sorted first entry.
  const sameRoute = editor?.projectCode === projectCode && editor.routeCode === documentCode;
  const selectedCode = documentCode ?? (sameRoute ? editor?.document?.document_code : undefined) ?? filtered[0]?.document_code;
  const detailQuery = useQuery({
    queryKey: ['architecture-document', selectedCode],
    queryFn: () => getArchitectureDocument(selectedCode as string, 'metadata'),
    enabled: Boolean(selectedCode),
    refetchOnWindowFocus: 'always',
  });
  const { failed, retry } = projectReadErrors([libraryQuery, detailQuery]);
  const currentProject = projectQuery.data?.code === projectCode;
  const listed = documents.find(item => item.document_code === selectedCode);
  const canCreate = currentProject && canWrite && !failed && !retry;
  const selectedDocument = !failed && detailQuery.data?.project_code === projectCode && detailQuery.data.document_code === selectedCode
    ? { ...detailQuery.data, can_edit: currentProject && keepWriteDraft && listed?.can_edit !== false && detailQuery.data.can_edit }
    : undefined;
  const keepEditor = sameRoute && currentProject && keepWriteDraft && !failed
    && (!editor?.document || (selectedDocument?.can_edit && editor.document.document_code === selectedDocument.document_code));
  if (editor && !keepEditor) setEditor(null);

  function openEditor(document?: ArchitectureDocumentDetail) {
    if (canCreate && (!document || document.can_edit)) setEditor({ projectCode, routeCode: documentCode, document });
  }

  async function saved(document: ArchitectureDocumentDetail) {
    setEditor(null);
    setNotice({ projectCode, title: document.title, revision: document.current_revision });
    navigateWorkspace(projectHomeWorkspacePath(projectCode, 'architecture', document.document_code));
  }

  if (projectQuery.error instanceof ApiError && !transientTaskError(projectQuery.error)) {
    return <WorkbenchError error={projectQuery.error} retry={projectQuery.refetch} />;
  }
  if (failed === libraryQuery) return <WorkbenchError error={failed.error} retry={failed.refetch} />;
  return <ProjectSyncBoundary retry={retry}>
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50">
    <section className="mx-auto max-w-[1408px] p-4 sm:p-6">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-4"><div><h1 className="ui-page-title">{t("架构设计")}</h1><p className="ui-page-description">{t("维护系统边界、组件关系和部署方案，图源与说明按版本保存。")}</p></div>{canCreate && <button type="button" onClick={() => openEditor()} className="ui-button ui-button-primary">{t("新建架构设计")}</button>}</header>
      {projectArchived ? <p role="status" className="mb-4 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm leading-6 text-slate-600">{t("项目已归档，架构设计为只读状态。已有资料与历史版本仍可阅读、下载。")}</p> : projectQuery.error ? <div role="alert" className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-6 text-amber-800">{t("暂时无法确认项目状态，恢复后可新建架构设计。")}<button type="button" onClick={() => void projectQuery.refetch()} className="ml-2 font-semibold underline underline-offset-2">{t("重试读取项目")}</button></div> : projectQuery.isPending && <p role="status" className="mb-4 text-sm text-slate-500">{t("正在读取项目状态…")}</p>}
      {notice?.projectCode === projectCode && <div role="status" className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700"><span>{t("「{value0}」已保存为 r{value1}", { value0: notice.title, value1: String(notice.revision) })}</span><button type="button" className="shrink-0 font-semibold" onClick={() => setNotice(null)}>{t("关闭")}</button></div>}
      <div className="grid items-start gap-5 xl:grid-cols-[300px_minmax(0,1fr)]">
        <DocumentDirectory label={t("架构设计列表")} count={documents.length} selected={selectedCode}><header className="space-y-3 shrink-0 border-b border-slate-100 p-4"><h2 className="text-sm font-semibold text-slate-800">{t("架构资料")}<span className="ml-1 font-normal text-slate-400">{documents.length}</span></h2><input type="search" aria-label={t("搜索架构设计")} value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("搜索标题、摘要或编码")} className="form-control w-full" /></header><div className="scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">{libraryQuery.isLoading ? <p className="p-4 text-sm text-slate-500">{t("正在加载架构资料…")}</p> : filtered.length ? filtered.map((item) => <a key={item.document_code} href={projectHomeWorkspacePath(projectCode, 'architecture', item.document_code)} aria-current={selectedCode === item.document_code ? 'page' : undefined} className={`mb-2 block rounded-xl border p-3 last:mb-0 ${selectedCode === item.document_code ? 'border-cyan-200 bg-cyan-50' : 'border-transparent hover:bg-slate-50'}`}><div className="flex items-center justify-between gap-2 text-xs text-slate-400"><span>{t(ARCHITECTURE_KIND_LABEL[item.content_kind])}</span><span>r{item.current_revision}</span></div><h3 className="mt-2 break-words text-sm font-semibold text-slate-900">{item.title}</h3>{item.summary && <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-slate-500">{item.summary}</p>}</a>) : <p className="p-5 text-center text-sm text-slate-400">{search.trim() ? t('没有匹配的架构资料。') : t('尚未添加架构资料。')}</p>}</div></DocumentDirectory>
        <div className="min-w-0">{detailQuery.isLoading && selectedCode ? <p className="rounded-2xl border border-slate-200 bg-white p-8 text-sm text-slate-500">{t("正在加载架构设计…")}</p> : failed ? <WorkbenchError error={failed.error} retry={failed.refetch} /> : selectedDocument ? <ArchitectureDocumentReader key={selectedDocument.document_code} document={selectedDocument} onEdit={() => openEditor(selectedDocument)} /> : <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-8 text-center"><h2 className="text-base font-semibold text-slate-700">{documentCode ? t('此架构资料不属于当前项目。') : canCreate ? t('为项目添加第一份架构设计') : t('尚无架构设计')}</h2><p className="mt-3 text-sm leading-6 text-slate-500">{canCreate ? t('支持 Mermaid、draw.io 与图片。可导入现有图源，也可从模板开始绘制。') : projectArchived ? t('项目恢复后可添加新的架构资料。') : t('确认项目状态后可新建架构资料。')}</p>{!documentCode && canCreate && <button type="button" className="ui-button ui-button-primary mt-5" onClick={() => openEditor()}>{t("新建架构设计")}</button>}</div>}</div>
      </div>
    </section>
    {keepEditor && editor && <ArchitectureDocumentEditor projectCode={projectCode} initial={editor.document}
      latest={editor.document ? selectedDocument : undefined} onClose={() => setEditor(null)} onSaved={saved} />}
  </main>
  </ProjectSyncBoundary>;
}

export function filterArchitectureDocuments(documents: ArchitectureDocumentSummary[], search: string): ArchitectureDocumentSummary[] {
  const needle = search.trim().toLocaleLowerCase();
  return needle ? documents.filter((item) => [item.title, item.summary, item.document_code, t(ARCHITECTURE_KIND_LABEL[item.content_kind])].join(' ').toLocaleLowerCase().includes(needle)) : documents;
}

export async function invalidateArchitectureDocumentQueries(queryClient: QueryClient, projectCode: string, documentCode: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['architecture-documents', projectCode] }),
    queryClient.invalidateQueries({ queryKey: ['architecture-document', documentCode] }),
    queryClient.invalidateQueries({ queryKey: ['handoff-library', projectCode] }),
    queryClient.invalidateQueries({ queryKey: ['handoff-document', documentCode] }),
  ]);
}

function architectureBase(projectCode: string, document?: ArchitectureDocumentDetail) {
  return { projectCode, code: document?.document_code, revision: document?.current_revision, values: architectureDraft(document) };
}

// The SVG belongs to one exact source. Never merge it independently of its format and bytes.
function architectureFields({ title, summary, notes_markdown, content_kind, source_content, preview_svg }: ArchitectureDraft) {
  return { title, summary, notes_markdown, diagram: { content_kind, source_content, preview_svg } };
}

type ArchitectureFields = ReturnType<typeof architectureFields>;

function describeArchitectureField(_key: keyof ArchitectureFields, value: ArchitectureFields[keyof ArchitectureFields]) {
  if (typeof value === 'string') return value;
  const format = t(ARCHITECTURE_KIND_LABEL[value.content_kind]);
  const source = value.source_content;
  if (value.content_kind === 'image') {
    const mime = /^data:image\/(png|jpeg|webp);base64,/.exec(source);
    return mime ? `${format} · ${mime[1].toUpperCase()} · ${Math.ceil((source.length - mime[0].length) * 0.75 / 1024)} KiB` : format;
  }
  return format + '\n' + (source.length > 480 ? source.slice(0, 480) + '…' : source);
}

export function ArchitectureDocumentEditor({ projectCode, initial, latest = initial, onClose, onSaved }: {
  projectCode: string;
  initial?: ArchitectureDocumentDetail;
  latest?: ArchitectureDocumentDetail;
  onClose: () => void;
  onSaved: (document: ArchitectureDocumentDetail) => Promise<void> | void;
}) {
  useLocale();
  const queryClient = useQueryClient();
  const paused = useProjectReadPaused();
  const [base, setBase] = useState(() => architectureBase(projectCode, initial));
  const [draft, setDraft] = useState(base.values);
  const [localError, setLocalError] = useState('');
  const [drawioOpen, setDrawioOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [previewTab, setPreviewTab] = useState<'diagram' | 'notes'>('diagram');
  const starters = useRef<Partial<Record<ArchitectureContentKind, string>>>({});
  const formatSources = useRef<Partial<Record<ArchitectureContentKind, { source: string; preview: string | null; changed: boolean }>>>({});
  const fileInput = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const previewDraft = useDeferredValue(draft);
  const active = useRef(true);
  const valid = base.projectCode === projectCode && base.code === initial?.document_code
    && (!initial || (initial.can_edit && initial.project_code === projectCode && latest?.project_code === projectCode
      && latest.document_code === base.code && latest.can_edit));
  const newer = valid && latest && base.revision !== undefined && latest.current_revision > base.revision ? latest : undefined;
  const changed = (Object.keys(draft) as (keyof ArchitectureDraft)[]).some(key => draft[key] !== base.values[key]);
  const otherChanges = Object.entries(formatSources.current).some(([kind, stored]) => kind !== draft.content_kind && stored.changed);
  const guard = useDraftGuard(Boolean(valid && (changed || otherChanges || drawioOpen || importing)), t('有未保存的修改，确定放弃吗？'));
  const mutation = useMutation({
    mutationFn: async (input: ArchitectureDocumentInput | ArchitectureDocumentRevisionInput) => {
      if (Boolean(base.code) !== ('base_revision' in input)) {
        throw new Error(t('架构资料读取不完整，请刷新文档后重试。'));
      }
      const document = base.code && 'base_revision' in input
        ? await reviseArchitectureDocument(base.code, input, 'metadata')
        : await createArchitectureDocument(projectCode, input, 'metadata');
      if (document.project_code !== projectCode || !document.document_code || (base.code && document.document_code !== base.code)) {
        throw new Error(t('架构资料读取不完整，请刷新文档后重试。'));
      }
      return document;
    },
    onSuccess: async (document) => {
      if (!active.current) return;
      guard.markSaved();
      queryClient.setQueryData(['architecture-document', document.document_code], document);
      void invalidateArchitectureDocumentQueries(queryClient, projectCode, document.document_code);
      await onSaved(document);
    },
    onError: (error) => {
      if (!active.current) return;
      const denied = error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
      if (base.code && (denied || isArchitectureRevisionConflict(error))) {
        void invalidateArchitectureDocumentQueries(queryClient, projectCode, base.code);
      }
      if (denied) {
        void queryClient.invalidateQueries({ queryKey: ['project', projectCode] });
        onClose();
      }
    },
  });
  const pending = mutation.isPending || importing;
  const conflict = Boolean(base.code && mutation.error && isArchitectureRevisionConflict(mutation.error));
  const submitDisabled = pending || paused || drawioOpen || Boolean(newer) || conflict;

  useEffect(() => {
    active.current = true;
    titleInput.current?.focus();
    return () => { active.current = false; };
  }, []);

  if (!valid) return null;

  function close() {
    if (!pending && !drawioOpen && guard.confirmDiscard()) onClose();
  }

  function closeDiagram() {
    if (window.confirm(t('关闭编辑器将放弃尚未返回的图表修改，确定关闭吗？'))) setDrawioOpen(false);
  }

  function downloadSource(view: ArchitectureView, revision?: number) {
    try {
      downloadFile(architectureSourceFile(view.content_kind, view.source_content, view.title || 'architecture-draft', revision));
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : String(error));
    }
  }

  function rememberSource() {
    const original = draft.content_kind === base.values.content_kind;
    const source = original ? base.values.source_content : starters.current[draft.content_kind];
    const preview = original ? base.values.preview_svg : null;
    formatSources.current[draft.content_kind] = {
      source: draft.source_content, preview: draft.preview_svg,
      changed: draft.source_content !== source || draft.preview_svg !== preview,
    };
  }

  function changeKind(kind: ArchitectureContentKind) {
    rememberSource();
    const stored = formatSources.current[kind];
    // A later locale switch must not make an untouched template look edited.
    const source = stored?.source ?? (starters.current[kind] ??= architectureTemplate(kind));
    setDraft({ ...draft, content_kind: kind, source_content: source, preview_svg: stored?.preview ?? null });
    setLocalError('');
  }

  async function importFile(file?: File) {
    if (!file) return;
    setImporting(true);
    setLocalError('');
    try {
      const imported = await importArchitectureSource(file);
      if (imported.content_kind !== draft.content_kind) rememberSource();
      setDraft((current) => ({ ...current, ...imported, preview_svg: null, title: current.title || file.name.replace(/\.[^.]+$/, '') }));
    } catch (error) { setLocalError(error instanceof Error ? error.message : String(error)); }
    finally { setImporting(false); }
  }

  function submit() {
    if (submitDisabled) return;
    const error = validateArchitectureDraft(draft, Boolean(initial));
    setLocalError(error ?? '');
    if (error) return;
    if (otherChanges && !window.confirm(t('保存当前格式后，其他格式中暂存的修改将丢失。确定继续吗？'))) return;
    mutation.mutate(architectureWriteInput(draft, base.revision));
  }

  function merge({ diagram, ...fields }: ArchitectureFields) {
    if (!newer || pending || paused || drawioOpen) return;
    const cached = formatSources.current[diagram.content_kind];
    if (diagram.content_kind !== draft.content_kind && cached?.changed
      && (cached.source !== diagram.source_content || cached.preview !== diagram.preview_svg)
      && !window.confirm(t('有未保存的修改，确定放弃吗？'))) return;
    setBase(architectureBase(projectCode, newer));
    setDraft({ ...draft, ...fields, ...diagram });
    setLocalError('');
    mutation.reset();
  }

  return <DialogLayer className="flex items-center justify-center bg-slate-950/55 p-2 sm:p-5"
    onDismiss={close} dismissDisabled={pending || drawioOpen}>
    <section role="dialog" aria-modal="true" aria-labelledby="architecture-editor-title" className="flex max-h-[94vh] w-full max-w-[1280px] flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 p-4 sm:px-6"><div><h2 id="architecture-editor-title" className="text-lg font-bold text-slate-950">{initial ? t('编辑架构设计') : t('新建架构设计')}</h2><p className="mt-1 text-xs leading-5 text-slate-500">{initial ? t("基于第 {value0} 版创建新版本，保留已有历史。", { value0: String(base.revision) }) : t('图源、架构说明与预览图将保存为同一版本。')}</p></div><button type="button" disabled={pending || drawioOpen} onClick={close} className="ui-button ui-button-secondary ui-button-compact">{t("关闭")}</button></header>
      <ProjectFormControls>
      <form onSubmit={(event) => { event.preventDefault(); submit(); }} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 overflow-y-auto p-4 sm:p-6">
          {newer && <div className="mb-4">
            <DraftChanges key={newer.current_revision} revision={newer.current_revision}
              base={architectureFields(base.values)} draft={architectureFields(draft)} latest={architectureFields(architectureDraft(newer))}
              labels={{ title: '架构名称', summary: '摘要', diagram: '架构图源', notes_markdown: '架构说明' }}
              format={describeArchitectureField} onMerge={merge} />
            {(newer.content_kind !== draft.content_kind || newer.source_content !== draft.source_content) &&
              <button type="button" className="ui-button ui-button-secondary ui-button-compact mt-2"
                onClick={() => downloadSource(newer, newer.current_revision)}>{t('下载图源')} · r{newer.current_revision}</button>}
          </div>}
          <fieldset disabled={pending} className="grid min-w-0 gap-6 xl:grid-cols-2">
            <div className="min-w-0 space-y-4">
              <label className="block text-sm font-semibold text-slate-700">{t("架构名称")}<input ref={titleInput} required maxLength={200} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} placeholder={t("例如：系统总体架构")} className="form-control mt-2 w-full" /></label>
              <label className="block text-sm font-semibold text-slate-700">{t("摘要")}<textarea rows={2} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} placeholder={t("说明此图的范围与用途")} className="form-control mt-2 w-full resize-y" /></label>
              <div className="flex flex-wrap items-end gap-3"><label className="min-w-[150px] flex-1 text-sm font-semibold text-slate-700">{t("图源格式")}<select aria-label={t("图源格式")} value={draft.content_kind} onChange={(event) => changeKind(event.target.value as ArchitectureContentKind)} className="form-control mt-2 w-full bg-white">{Object.entries(ARCHITECTURE_KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}</select></label><button type="button" onClick={() => fileInput.current?.click()} className="ui-button ui-button-secondary">{importing ? t('导入中…') : t('导入图源')}</button><input ref={fileInput} type="file" accept=".mmd,.mermaid,.drawio,.xml,.png,.jpg,.jpeg,.webp" aria-label={t("导入架构图源")} className="hidden" onChange={(event) => { void importFile(event.target.files?.[0]); event.target.value = ''; }} /></div>
              {draft.content_kind === 'drawio' && <div className="rounded-xl border border-cyan-100 bg-cyan-50 p-4"><div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm font-medium text-cyan-900">{t("在画布中拖拽绘制架构图")}</p><button type="button" onClick={() => setDrawioOpen(true)} className="ui-button ui-button-secondary">{t("打开 draw.io 编辑器")}</button></div><p className="mt-2 text-xs leading-5 text-cyan-700">{t("编辑器需连接 diagrams.net。在画布保存后，再保存本页版本；也可直接导入或修改 XML 图源。")}</p></div>}
              {draft.content_kind !== 'image' ? <label className="block text-sm font-semibold text-slate-700">{draft.content_kind === 'drawio' ? t('XML 图源') : t('Mermaid 图源')}<textarea aria-label={t("架构图源")} rows={11} spellCheck={false} value={draft.source_content} onChange={(event) => setDraft(updateArchitectureSource(draft, event.target.value))} className="form-control mt-2 w-full resize-y font-mono text-xs leading-6" /></label> : <div className="rounded-xl border border-dashed border-slate-300 p-5 text-center"><p className="text-sm text-slate-600">{draft.source_content ? t('图片已载入，可在右侧或下方预览。') : t('上传 PNG、JPEG 或 WebP 架构图。')}</p><button type="button" className="ui-button ui-button-secondary mt-3" onClick={() => fileInput.current?.click()}>{draft.source_content ? t('更换图片') : t('选择图片')}</button></div>}
              <p className="text-xs leading-5 text-slate-400">{t("支持 .mmd、.drawio 与 PNG/JPEG/WebP，图源内容最多 6 MiB。切换格式会暂存当前图源。")}</p>
              <label className="block text-sm font-semibold text-slate-700">{t("架构说明")}<span className="text-xs font-normal text-slate-400">Markdown</span><textarea aria-label={t("架构说明")} rows={6} value={draft.notes_markdown} onChange={(event) => setDraft({ ...draft, notes_markdown: event.target.value })} placeholder={t("记录组件职责、关键决策与边界约束。")} className="form-control mt-2 w-full resize-y font-mono text-sm leading-6" /></label>
              {initial && <label className="block text-sm font-semibold text-slate-700">{t("修改说明")}<input required value={draft.change_summary} onChange={(event) => setDraft({ ...draft, change_summary: event.target.value })} placeholder={t("说明本次变更的原因与内容")} className="form-control mt-2 w-full" /></label>}
            </div>
            <section aria-label={t("架构实时预览")} className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-slate-50/60 xl:self-start"><header className="flex gap-4 border-b border-slate-200 bg-white px-4"><button type="button" onClick={() => setPreviewTab('diagram')} className={`border-b-2 py-3 text-sm font-semibold ${previewTab === 'diagram' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500'}`}>{t("图形预览")}</button><button type="button" onClick={() => setPreviewTab('notes')} className={`border-b-2 py-3 text-sm font-semibold ${previewTab === 'notes' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500'}`}>{t("说明预览")}</button></header><div className="max-h-[640px] min-h-[260px] overflow-auto p-3">{previewTab === 'diagram' ? <ArchitecturePreview document={previewDraft} /> : previewDraft.notes_markdown.trim() ? <MarkdownDocument content={previewDraft.notes_markdown} /> : <p className="p-5 text-sm text-slate-400">{t("填写架构说明后即可预览。")}</p>}</div></section>
          </fieldset>
        </div>
        <footer className="shrink-0 space-y-3 border-t border-slate-200 bg-white p-4 sm:px-6">
          {localError && <ArchitectureError error={localError} />}
          {mutation.error && !conflict && <ArchitectureError error={mutation.error} />}
          {conflict && !newer && <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-800">
            {t('其他成员已保存新版本，当前草稿已保留。请重新同步后核对修改。')}
            <button type="button" className="ml-2 font-semibold underline underline-offset-2"
              onClick={() => base.code && void invalidateArchitectureDocumentQueries(queryClient, projectCode, base.code)}>{t('重新同步')}</button>
          </div>}
          {(newer || conflict) && <button type="button" className="ui-button ui-button-secondary ui-button-compact"
            onClick={() => downloadFile({ filename: 'architecture-draft.json', blob: new Blob([
              JSON.stringify({ ...draft, document_code: base.code, base_revision: base.revision }, null, 2),
            ], { type: 'application/json' }) })}>{t('下载草稿备份')}</button>}
          <div className="flex flex-wrap items-center justify-between gap-3"><button type="button" disabled={pending || !draft.source_content} onClick={() => downloadSource(draft)} className="ui-button ui-button-secondary ui-button-compact">{t("下载当前图源")}</button><div className="flex gap-2"><button type="button" disabled={pending} onClick={close} className="ui-button ui-button-secondary">{t("取消")}</button><button type="submit" disabled={submitDisabled} className="ui-button ui-button-primary">{pending ? t('保存中…') : initial ? t('保存新版本') : t('保存架构设计')}</button></div></div>
        </footer>
      </form>
      </ProjectFormControls>
    </section>
    {drawioOpen && <DialogLayer className="flex items-center justify-center bg-slate-950/65 p-2 sm:p-4" onDismiss={closeDiagram}>
      <section role="dialog" aria-modal="true" aria-label={t("draw.io 图形编辑")} className="max-h-[96dvh] w-full max-w-[1600px] overflow-y-auto rounded-2xl bg-white px-3 pb-3 shadow-xl">
        <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-2 bg-white py-3">
          <h3 className="ui-section-title">{t("draw.io 图形编辑")}</h3>
          <button type="button" className="ui-button ui-button-secondary" onClick={closeDiagram}>{t("关闭编辑器")}</button>
        </header>
        <ProjectFormControls>
          <p className="mb-3 px-1 text-sm leading-6 text-slate-600">{t("在 draw.io 中保存后返回架构草稿，再点击“保存新版本”完成版本保存。")}</p>
          <DrawioEditor source={draft.source_content} onClose={() => setDrawioOpen(false)}
            onSave={({ source, previewSvg }) => {
              setDraft(current => ({ ...current, source_content: source, preview_svg: previewSvg ?? null }));
              setDrawioOpen(false);
            }} />
        </ProjectFormControls>
      </section>
    </DialogLayer>}
  </DialogLayer>;
}

function ArchitectureError({ error }: { error: unknown }) {
  return <p role="alert" className="break-words text-sm leading-6 text-rose-700">{t(error instanceof Error ? error.message : String(error))}</p>;
}
