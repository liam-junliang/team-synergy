import { useProjectAccess } from './useProjectAccess';
import { t, getLocale, systemFolderName } from './i18n.ts';
import { useLocale } from './useLocale';
import { userFacingError } from './apiError';
import { WorkbenchError } from './WorkspaceFeedback';
import { skipToken, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import {
  createHandoffFolder,
  getHandoffDocument,
  listHandoffLibrary,
  updateHandoffFolder,
  type HandoffDocumentDetail,
  type HandoffDocumentRevision,
  type HandoffDocumentSummary,
  type HandoffFolder,
  type ArchitectureDocumentDetail,
  type TestAssetDetail,
} from './api';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import { focusMarkdownBlock, MarkdownDocument, nearestMarkdownBlock } from './MarkdownDocument';
import { ArchitectureDocumentEditor, ArchitectureDocumentReader } from './ArchitectureWorkbench';
import { TestAssetEditor, TestAssetReader } from './TestAssets';
import { DocumentVersionContent, DocumentVersionHistory as ProjectDocumentHistory, formatDocumentDate as formatDate } from './DocumentVersionHistory';
import { DocumentReaderHeader } from './DocumentReaderHeader';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import { ProjectSyncBoundary, projectReadErrors } from './taskRefresh';
import { canonicalDocumentKind, HandoffDocumentEditor, kindMeta } from './HandoffDocumentEditor';
export { canonicalDocumentKind, handoffRevisionInput } from './HandoffDocumentEditor';
import { DocumentQualityPanel } from './DocumentQualityPanel';
import { ProjectMemoryPanel } from './ProjectMemoryPanel';
import { isDocumentLibraryTestAsset } from '../../../packages/contracts/src/testing';
import { navigateWorkspace, readWorkspaceRoute } from './workspaceNavigation';
import { projectMemoryQueryKey } from './memoryManagementApi';
import { SystemAgentAnnotation } from './SystemAgentPanel';
import { systemAgentDocumentEligible } from './systemAgentApi';
import { projectDocumentWorkspacePath, projectFolderWorkspacePath, projectHomeWorkspacePath, requirementWorkspacePath, testingWorkspacePath } from './workspaceRouting';
export { MarkdownDocument } from './MarkdownDocument';
export { DocumentVersionHistory as ProjectDocumentHistory } from './DocumentVersionHistory';

/** Old bookmarks resolve to the original evidence, which is maintained in Testing. */
export function testingEvidencePath(document?: HandoffDocumentDetail): string | null {
  const asset = document?.testing_asset;
  if (document?.source_kind !== 'testing' || !asset || asset.code !== document.document_code ||
      asset.project_code !== document.project_code || isDocumentLibraryTestAsset(asset)) return null;
  return testingWorkspacePath(document.project_code, 'assets', asset.code);
}

export function ProjectDocumentsWorkbench({ projectCode, projectId, documentCode, folderCode, createDocument = false }: { projectCode?: string; projectId?: string; documentCode?: string; folderCode?: string; createDocument?: boolean }) {
  useLocale();
  const { projectName, memberName } = useProjectDisplayNames();
  const queryClient = useQueryClient();
  const activeProjectCode = projectCode ?? projectId ?? '';
  const { project, canWrite, keepWriteDraft } = useProjectAccess(activeProjectCode);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [selectedDocumentCode, setSelectedDocumentCode] = useState<string | null>(documentCode ?? null);
  const [selectedFolderCode, setSelectedFolderCode] = useState<string | null>(folderCode ?? null);
  const [collapsedFolderCodes, setCollapsedFolderCodes] = useState<Set<string>>(() => new Set());
  const [selectedVersion, setSelectedVersion] = useState<{ code: string; revision: number } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [mobileDirectoryOpen, setMobileDirectoryOpen] = useState(false);
  const [dialog, setDialog] = useState<LibraryDialog | null>(() =>
    createDocument ? { kind: 'document', folder: folderCode ?? null } : null);
  const [destination, setDestination] = useState<string>();
  // Navigate once the closed editor has released its unsaved-change guard.
  useEffect(() => {
    if (!destination) return;
    setDestination(undefined);
    navigateWorkspace(destination, { replace: true });
  }, [destination]);
  const documentPaneRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const mobileDirectoryToggle = useRef<HTMLButtonElement>(null);
  const readingPosition = useRef(0);
  const historyToggleRef = useRef<HTMLButtonElement>(null);

  const libraryQuery = useQuery({
    queryKey: ['handoff-library', activeProjectCode, deferredQuery],
    queryFn: () => listHandoffLibrary(activeProjectCode, deferredQuery),
    placeholderData: previous => previous?.project_code === activeProjectCode ? previous : undefined,
    enabled: Boolean(activeProjectCode),
  });
  const { failed, retry } = projectReadErrors([libraryQuery]);
  const source = !failed && libraryQuery.data?.project_code === activeProjectCode ? libraryQuery.data : undefined;
  const library = useMemo(() => source ? {
    ...source, can_create: canWrite && source.can_create,
    folders: source.folders.map(folder => ({ ...folder, can_edit: canWrite && folder.can_edit })),
  } : undefined, [source, canWrite]);
  const activeFolders = useMemo(() => library?.folders.filter(folder => folder.status === 'active') ?? [], [library]);
  const index = useMemo(() => folderIndex(activeFolders), [activeFolders]);
  const documentFolders = useMemo(() => activeFolders.filter(folder =>
    folder.system_role !== 'root' && !index.source(folder.folder_code)), [activeFolders, index]);
  const activeDocuments = useMemo(() => library?.documents.filter(document => document.status === 'active') ?? [], [library]);
  const byFolder = useMemo(() => groupByParent(activeDocuments, document => document.folder_code), [activeDocuments]);
  const folderDocuments = useMemo(() => handoffFolderDocuments(activeDocuments, activeFolders, selectedFolderCode), [activeDocuments, activeFolders, selectedFolderCode]);
  const selectedFolder = selectedFolderCode ? index.byCode.get(selectedFolderCode) : undefined;
  const missingFolder = Boolean(selectedFolderCode && !selectedFolder);
  const selectedSystemRole = index.role(selectedFolderCode);
  const sourceFolderSelected = index.source(selectedFolderCode);
  const effectiveDocumentCode = selectedDocumentCode ?? folderDocuments[0]?.document_code ?? null;
  const viewRevision = selectedVersion && selectedVersion.code === effectiveDocumentCode ? selectedVersion.revision : null;
  function setViewRevision(revision: number | null) {
    setSelectedVersion(revision !== null && effectiveDocumentCode ? { code: effectiveDocumentCode, revision } : null);
  }

  useEffect(() => {
    if (!library || (documentCode && selectedDocumentCode === documentCode)) return;
    if (selectedDocumentCode && folderDocuments.some((document) => document.document_code === selectedDocumentCode)) return;
    setSelectedDocumentCode(folderDocuments[0]?.document_code ?? null);
  }, [folderDocuments, documentCode, library, selectedDocumentCode]);

  const documentQuery = useQuery({
    queryKey: ['handoff-document', effectiveDocumentCode],
    queryFn: effectiveDocumentCode ? () => getHandoffDocument(effectiveDocumentCode, 'metadata') : skipToken,
    refetchOnWindowFocus: effectiveDocumentCode ? 'always' : false,
  });
  const documentRead = projectReadErrors([documentQuery]);
  const documentProjectMismatch = Boolean(documentQuery.data && (documentQuery.data.project_code !== activeProjectCode ||
    documentQuery.data.document_code !== effectiveDocumentCode));
  const document = documentRead.failed || documentProjectMismatch || !documentQuery.data ? undefined : {
    ...documentQuery.data, can_edit: canWrite && documentQuery.data.can_edit,
    source_can_edit: keepWriteDraft && documentQuery.data.source_can_edit,
  };
  const documentFolder = activeFolders.find(folder => folder.folder_code === document?.folder_code);
  const evidencePath = testingEvidencePath(document);

  useEffect(() => {
    if (evidencePath) navigateWorkspace(evidencePath, { replace: true });
  }, [evidencePath]);

  useEffect(() => {
    const page = pageRef.current;
    if (!page) return;
    const measure = () => page.style.setProperty('--library-viewport-height', `${page.clientHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    return () => observer.disconnect();
  }, [activeProjectCode, libraryQuery.isLoading, libraryQuery.isError]);

  useEffect(() => {
    setSelectedVersion(null);
    setHistoryOpen(false);
    const page = pageRef.current, pane = documentPaneRef.current;
    if (page && pane && page.scrollTop) {
      const distance = pane.getBoundingClientRect().top - page.getBoundingClientRect().top - (mobileDirectoryToggle.current?.offsetHeight ?? 0);
      if (distance < 0) page.scrollBy({ top: distance });
    }
  }, [effectiveDocumentCode]);

  useEffect(() => {
    const selectedDocument = activeDocuments.find((item) => item.document_code === effectiveDocumentCode);
    if (!selectedDocument?.folder_code) return;
    const pathCodes = new Set<string>();
    let folderCode: string | null = selectedDocument.folder_code;
    while (folderCode && !pathCodes.has(folderCode)) {
      pathCodes.add(folderCode);
      folderCode = index.byCode.get(folderCode)?.parent_folder_code ?? null;
    }
    setCollapsedFolderCodes((current) => {
      if (![...pathCodes].some((code) => current.has(code))) return current;
      const next = new Set(current);
      pathCodes.forEach((code) => next.delete(code));
      return next;
    });
  }, [activeDocuments, effectiveDocumentCode, index]);

  const keepDialog = keepWriteDraft && source && dialog && (dialog.kind === 'folder'
    ? (dialog.current ? source.folders.some(folder => folder.folder_code === dialog.current?.folder_code
        && folder.status === 'active' && folder.can_edit && !folder.system_role) : source.can_create)
    : (dialog.code
        ? document?.document_code === dialog.code && documentQuery.data?.can_edit && !isSourceDocument(document)
        : source.can_create && !sourceFolderSelected && !missingFolder && selectedSystemRole !== 'root'));
  useEffect(() => {
    if (dialog && !keepDialog && !libraryQuery.isLoading && !project.isLoading) setDialog(null);
  }, [dialog, keepDialog, libraryQuery.isLoading, project.isLoading]);

  function openFolderDialog(folder?: HandoffFolder, parentCode: string | null = selectedFolderCode) {
    if (folder?.system_role || (!folder && !index.canCreate(parentCode))) return;
    setDialog({ kind: 'folder', current: folder ?? null, parent: folder ? folder.parent_folder_code : parentCode });
  }

  function openDocumentDialog(current?: HandoffDocumentDetail) {
    if ((!current && selectedSystemRole === 'root') || isSourceDocument(current) || index.source(current?.folder_code ?? selectedFolderCode)) return;
    setDialog({ kind: 'document', code: current?.document_code, folder: selectedFolderCode });
  }

  function documentSaved(saved: HandoffDocumentSummary) {
    setSelectedDocumentCode(saved.document_code);
    setSelectedFolderCode(saved.folder_code);
    setDialog(null);
    const route = readWorkspaceRoute(window.location);
    if (createDocument && route.view === 'documents' && route.projectCode === activeProjectCode && route.folderCode === folderCode && route.createDocument) {
      setDestination(projectDocumentWorkspacePath(activeProjectCode, saved.document_code));
    }
    void invalidateProjectDocumentQueries(queryClient, activeProjectCode, saved.document_code);
  }

  function closeDocumentDialog() {
    setDialog(null);
    if (createDocument && folderCode) setDestination(projectFolderWorkspacePath(activeProjectCode, folderCode));
  }

  function toggleFolder(folderCode: string) {
    setCollapsedFolderCodes((current) => {
      const next = new Set(current);
      if (next.has(folderCode)) next.delete(folderCode);
      else next.add(folderCode);
      return next;
    });
  }

  function selectDocument(item: HandoffDocumentSummary) {
    setSelectedFolderCode(item.folder_code);
    setSelectedDocumentCode(item.document_code);
    setMobileDirectoryOpen(false);
    requestAnimationFrame(() => {
      const page = pageRef.current, pane = documentPaneRef.current;
      if (!page || !pane) return;
      page.scrollBy({ top: pane.getBoundingClientRect().top - page.getBoundingClientRect().top - (mobileDirectoryToggle.current?.offsetHeight ?? 0) });
      pane.focus({ preventScroll: true });
    });
  }

  function toggleMobileDirectory() {
    if (!mobileDirectoryOpen) readingPosition.current = pageRef.current?.scrollTop ?? 0;
    setMobileDirectoryOpen(!mobileDirectoryOpen);
    requestAnimationFrame(() => pageRef.current?.scrollTo({ top: mobileDirectoryOpen ? readingPosition.current : 0 }));
  }

  function renderDocuments(folderCode: string | null, depth: number) {
    return (byFolder.get(folderCode) ?? []).map((item) => (
      <button
        key={item.document_code}
        type="button"
        onClick={() => selectDocument(item)}
        aria-current={effectiveDocumentCode === item.document_code ? 'page' : undefined}
        title={item.title}
        style={{ paddingLeft: 12 + Math.min(depth, 6) * 12 }}
        className={`group flex w-full items-start gap-1.5 border-l-2 py-1.5 pr-2 text-left transition ${effectiveDocumentCode === item.document_code ? 'border-cyan-600 bg-cyan-50 text-cyan-950' : 'border-transparent text-slate-600 hover:bg-slate-50 hover:text-slate-950'}`}
      >
        <span className={`mt-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold ${kindMeta[canonicalDocumentKind(item.kind)].badge}`}>{kindMeta[canonicalDocumentKind(item.kind)].short}</span>
        <span className="min-w-0 flex-1 wrap-anywhere text-[13px] font-medium leading-5">{item.title}</span>
        <span className="shrink-0 text-[10px] leading-5 text-slate-500">r{item.current_revision}</span>
      </button>
    ));
  }

  function renderFolders(parentCode: string | null, depth = 0): ReactNode[] {
    return (index.children.get(parentCode) ?? []).flatMap((folder) => {
      const expanded = Boolean(deferredQuery.trim()) || !collapsedFolderCodes.has(folder.folder_code);
      return [<div key={`folder-${folder.folder_code}`}>
        <div
          style={{ paddingLeft: 8 + Math.min(depth, 6) * 12 }}
          className={`group flex items-center gap-1.5 py-1.5 pr-2 ${selectedFolderCode === folder.folder_code ? 'bg-slate-100' : 'hover:bg-slate-50'}`}
        >
          <button
            type="button"
            onClick={() => toggleFolder(folder.folder_code)}
            aria-label={t("{0}文件夹 {1}", { "0": expanded ? t('收起') : t('展开'), "1": systemFolderName(folder) })}
            aria-expanded={expanded}
            title={expanded ? t("收起文件夹") : t("展开文件夹")}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-[11px] text-slate-400 hover:bg-white hover:text-slate-700"
          >
            {expanded ? '▾' : '▸'}
          </button>
          <button type="button" aria-current={selectedFolderCode === folder.folder_code ? 'location' : undefined} onClick={() => { setSelectedFolderCode(folder.folder_code); setSelectedDocumentCode(null); setDialog(null); }} className="flex min-w-0 flex-1 items-center gap-2 text-left text-[13px] font-bold text-slate-700">
            <DocumentTreeIcon /><span className="min-w-0 wrap-anywhere leading-5">{systemFolderName(folder)}</span>
          </button>
          {folder.system_role && <span className="ui-meta shrink-0" title={t("系统固定目录，不可改名、移动、删除或新建子文件夹")}>{t("系统")}</span>}
          {library?.can_create && index.canCreate(folder.folder_code) && <button type="button" aria-label={t("在{0}下新建文件夹", { "0": systemFolderName(folder) })} title={t("新建子文件夹")} onClick={() => openFolderDialog(undefined, folder.folder_code)} className="rounded px-1 text-xs text-slate-500 hover:bg-white hover:text-cyan-700">＋</button>}
          {folder.can_edit && !folder.system_role && <button type="button" title={t("编辑文件夹")} onClick={() => openFolderDialog(folder)} className="invisible rounded px-1 text-xs text-slate-400 hover:bg-white hover:text-cyan-700 group-hover:visible">•••</button>}
        </div>
        {expanded && renderDocuments(folder.folder_code, depth + 1)}
        {expanded && renderFolders(folder.folder_code, depth + 1)}
      </div>];
    });
  }

  if (!activeProjectCode) return <main className="grid flex-1 place-items-center text-sm text-slate-500">{t('选择项目')}</main>;
  if (libraryQuery.isLoading) return <div className="grid flex-1 place-items-center text-sm text-slate-500">{t("正在加载项目文档库…")}</div>;
  if (failed && libraryQuery.error) return <WorkbenchError error={libraryQuery.error} retry={failed.refetch} />;

  return (
    <ProjectSyncBoundary retry={documentRead.failed ? retry : projectReadErrors([libraryQuery, documentQuery]).retry}>
    <main ref={pageRef} tabIndex={0} aria-label={t('文档库')} className="project-document-library min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 focus-visible:outline-cyan-600">
      <section className="mx-auto max-w-[1640px] p-3 sm:p-4">
        <header className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
            <h1 className="ui-page-title">{t("{0} · 文档", { "0": projectName || t('项目') })}</h1>
            <span className="text-xs text-slate-500">{t("{0} 文件夹 · {1} 文档", { "0": activeFolders.length, "1": activeDocuments.length })}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {library?.can_create && <button type="button" disabled={missingFolder || !index.canCreate(selectedFolderCode)} onClick={() => openFolderDialog()} className="ui-button ui-button-secondary">{t("新建文件夹")}</button>}
            {library?.can_create && <button type="button" disabled={missingFolder || sourceFolderSelected || selectedSystemRole === 'root'} onClick={() => openDocumentDialog()} className="ui-button ui-button-primary">{t("新建文档")}</button>}
          </div>
        </header>
        <ProjectMemoryPanel key={activeProjectCode} projectCode={activeProjectCode} onSelectDocument={code => {
          const target = activeDocuments.find(item => item.document_code === code);
          if (!target) return false;
          selectDocument(target);
          return true;
        }} />
        {missingFolder && <p role="alert" className="mb-4 rounded-lg bg-rose-50 px-4 py-3 text-sm text-rose-700">{t("该文件夹不存在或已归档，请从文档库重新选择。")}</p>}
        {selectedSystemRole === 'standards' && <p className="mb-4 text-sm leading-6 text-slate-500">{t("项目规范为固定目录，可添加和编辑规范文档，不能新建子文件夹；已有子目录和文档继续保留。")}</p>}
        {selectedSystemRole === 'requirements' && <p className="mb-4 text-sm leading-6 text-slate-500">{t("需求文档在此自动归集，可直接阅读正文和历史版本。新增与编辑请前往")}<a href={requirementWorkspacePath(activeProjectCode, { tab: 'documents' })} className="ml-1 font-medium text-cyan-700 hover:text-cyan-900">{t("需求文档页面")}</a>{getLocale() === 'zh-CN' ? '。' : '.'}</p>}
        {selectedSystemRole === 'architecture' && <p className="mb-4 text-sm leading-6 text-slate-500">{t("架构设计在此自动归集，图源、说明和历史版本与项目页面同步，可直接阅读和编辑。新增请前往")}<a href={projectHomeWorkspacePath(activeProjectCode, 'architecture')} className="ml-1 font-medium text-cyan-700 hover:text-cyan-900">{t("架构设计页面")}</a>{getLocale() === 'zh-CN' ? '。' : '.'}</p>}

        {selectedSystemRole === 'testing' && <p className="mb-4 text-sm leading-6 text-slate-500">{t('这里收录测试策略、验收矩阵与环境说明。源码包、日志和单次验收报告请在关联任务或测试执行中查看。')}<a href={testingWorkspacePath(activeProjectCode, 'assets')} className="ml-1 font-medium text-cyan-700 hover:text-cyan-900">{t('测试页面')}</a></p>}
        <button ref={mobileDirectoryToggle} type="button" onClick={toggleMobileDirectory} aria-expanded={mobileDirectoryOpen} aria-controls="project-document-directory" className="ui-button ui-button-secondary ui-button-compact sticky top-0 z-20 mb-1 lg:hidden">{t(mobileDirectoryOpen ? '返回文档正文' : '文档目录')}</button>
        <div className={`project-library-columns relative grid min-w-0 grid-cols-[minmax(0,1fr)] items-start gap-3 lg:grid-cols-[clamp(19rem,31%,24rem)_minmax(0,1fr)] ${historyOpen && document && !['architecture', 'testing'].includes(document.source_kind ?? '') ? 'xl:grid-cols-[clamp(19rem,29%,24rem)_minmax(0,1fr)_15rem]' : ''}`}>
          <aside id="project-document-directory" className={`${mobileDirectoryOpen ? 'flex' : 'hidden'} min-w-0 flex-col rounded-xl border border-slate-200 bg-white lg:sticky lg:top-0 lg:flex lg:max-h-[var(--library-viewport-height,80dvh)]`}>
            <div className="shrink-0 border-b border-slate-200 p-2">
              <label className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-slate-400 focus-within:border-cyan-500 focus-within:bg-white">
                <span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("搜索项目文档")} className="min-w-0 flex-1 bg-transparent text-sm text-slate-800 outline-none" />
              </label>
            </div>
            <div tabIndex={0} role="region" aria-label={t('文档目录')} className="min-h-0 min-w-0 py-1 focus-visible:outline-cyan-600 lg:overflow-y-auto">
              <div className={`group flex items-center gap-2 px-3 py-2 ${selectedFolderCode === null ? 'bg-slate-100' : 'hover:bg-slate-50'}`}>
                <button type="button" onClick={() => { setSelectedFolderCode(null); setSelectedDocumentCode(null); setDialog(null); }} className="flex min-w-0 flex-1 items-center gap-2 text-left text-[13px] font-bold text-slate-700"><DocumentTreeIcon library />{t("文档库")}</button>
                {library?.can_create && <button type="button" title={t("在根目录新建文件夹")} onClick={() => openFolderDialog(undefined, null)} className="invisible rounded px-1 text-slate-400 hover:bg-white group-hover:visible">＋</button>}
              </div>
              {renderDocuments(null, 0)}
              {renderFolders(null)}
              {activeDocuments.length === 0 && <p className="px-4 py-8 text-center text-xs leading-5 text-slate-400">{t("还没有项目文档")}<br />{t("从文件夹或文档开始整理")}</p>}
            </div>
          </aside>

          <section ref={documentPaneRef} tabIndex={-1} aria-label={t('文档正文')} className={`${mobileDirectoryOpen ? 'hidden lg:block' : ''} project-library-reader min-w-0 rounded-xl border border-slate-200 bg-white focus:outline-none`}>
            {documentQuery.isLoading ? <div className="grid h-full place-items-center text-sm text-slate-400">{t("正在读取文档…")}</div>
              : documentRead.failed ? <WorkbenchError error={documentRead.failed.error} retry={documentRead.failed.refetch} />
              : documentProjectMismatch ? <WorkbenchError error={t("该文档不属于当前项目，请从文档库重新选择。")} /> : document ? (() => {
              if (document.source_kind === 'architecture') return <ProjectArchitectureDocument key={document.document_code} document={document} />;
              if (evidencePath) return <p role="status" className="m-5 text-sm text-slate-600"><a href={evidencePath} className="text-cyan-700 underline">{t('前往原始测试资料')}</a></p>;
              if (document.source_kind === 'testing') return <ProjectTestingDocument key={document.document_code} document={document} />;
              const renderVersion = (historical: (HandoffDocumentRevision & { content: string }) | null) => {
                const shownContent = historical ? historical.content : document.content;
                return <article>
                  <ProjectDocumentHeader document={document} historical={historical} folderLabel={documentFolder ? systemFolderName(documentFolder) : undefined} historyOpen={historyOpen} historyToggleRef={historyToggleRef}
                    authorName={memberName(historical?.created_by_user_code ?? document.updated_by_user_code ?? '')}
                    onToggleHistory={() => setHistoryOpen(open => !open)} onReturnCurrent={() => setViewRevision(null)} onEdit={() => openDocumentDialog(document)}
                    notice={<DocumentQualityPanel key={`${document.document_code}:${historical?.revision ?? document.current_revision}`} projectCode={document.project_code} documentCode={document.document_code} revision={historical?.revision ?? document.current_revision} onLocate={line => locateDocumentQualityLine(documentPaneRef.current, line)} />} />
                  <div className="mx-auto max-w-[920px] px-4 py-3 sm:px-6 sm:py-4 lg:px-8">{!historical && systemAgentDocumentEligible(document) ? <SystemAgentAnnotation key={`${document.document_code}:${document.current_revision}`} target={{ project_code: document.project_code, document_code: document.document_code, title: document.title, base_revision: document.current_revision }} content={shownContent}><MarkdownDocument content={shownContent} outline={document.outline} /></SystemAgentAnnotation> : <MarkdownDocument content={shownContent} outline={historical ? undefined : document.outline} />}</div>
                </article>;
              };
              return viewRevision === null ? renderVersion(null) : <DocumentVersionContent kind="library" document={document}
                revision={viewRevision} onReturn={() => setViewRevision(null)}>{renderVersion}</DocumentVersionContent>;
            })() : <div className="grid h-full place-items-center px-8 text-center"><div><div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-cyan-50 text-2xl text-cyan-700">{t("文")}</div><h2 className="mt-4 text-lg font-bold text-slate-900">{t("选择一份项目文档")}</h2><p className="mt-2 text-sm text-slate-500">{t("从左侧目录查阅，或新建接口、部署、数据等项目资料。")}</p></div></div>}
          </section>

          {historyOpen && document && !['architecture', 'testing'].includes(document.source_kind ?? '') &&
            <ProjectDocumentHistory document={document} viewRevision={viewRevision} onSelect={setViewRevision}
              onClose={reason => {
                setHistoryOpen(false);
                if (reason === 'selection') documentPaneRef.current?.focus({ preventScroll: true });
                else historyToggleRef.current?.focus();
              }} />}
        </div>
      </section>

      {keepDialog && dialog?.kind === 'folder' && <FolderForm projectCode={activeProjectCode}
        current={dialog.current} folders={activeFolders} parent={dialog.parent} onClose={() => setDialog(null)}
        onSaved={folder => {
          setSelectedFolderCode(folder.folder_code);
          setSelectedDocumentCode(null);
          setDialog(null);
          void invalidateProjectDocumentQueries(queryClient, activeProjectCode);
        }} />}
      {keepDialog && dialog?.kind === 'document' && <HandoffDocumentEditor projectCode={activeProjectCode}
        documentCode={dialog.code} folderCode={dialog.folder} folders={documentFolders}
        onClose={closeDocumentDialog} onSaved={documentSaved} />}
    </main>
    </ProjectSyncBoundary>
  );
}

export function ProjectArchitectureDocument({ document }: { document: HandoffDocumentDetail }) {
  useLocale();
  const [editing, setEditing] = useState<ArchitectureDocumentDetail | null>(null);
  const architecture = document.architecture_document;
  const editable = document.source_can_edit && architecture?.can_edit && architecture.document_code === document.document_code &&
    architecture.project_code === document.project_code;
  useEffect(() => { if (!editable) setEditing(null); }, [editable]);
  if (!architecture || architecture.document_code !== document.document_code || architecture.project_code !== document.project_code) {
    return <p role="alert" className="m-5 rounded-xl bg-rose-50 p-4 text-sm text-rose-700">{t("架构资料读取不完整，请刷新文档后重试。")}</p>;
  }
  const readable = { ...architecture, can_edit: document.source_can_edit === true && architecture.can_edit };
  return <>
    <ArchitectureDocumentReader document={readable} embedded renderNotice={revision => <DocumentQualityPanel key={`${document.document_code}:${revision}`} projectCode={document.project_code} documentCode={document.document_code} revision={revision} />} onEdit={() => { if (readable.can_edit) setEditing(readable); }} />
    {editing && readable.can_edit && <ArchitectureDocumentEditor projectCode={document.project_code} initial={editing} latest={readable} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />}
  </>;
}

export function ProjectTestingDocument({ document }: { document: HandoffDocumentDetail }) {
  const [editing, setEditing] = useState<TestAssetDetail | null>(null);
  const asset = document.testing_asset;
  const editable = document.source_can_edit && asset?.can_edit && asset.code === document.document_code &&
    asset.project_code === document.project_code;
  useEffect(() => { if (!editable) setEditing(null); }, [editable]);
  if (!asset || asset.code !== document.document_code || asset.project_code !== document.project_code) return <p role="alert" className="m-5 rounded-xl bg-rose-50 p-4 text-sm text-rose-700">{t('测试资料读取不完整，请刷新后重试。')}</p>;
  const readable = { ...asset, can_edit: document.source_can_edit === true && asset.can_edit };
  return <><TestAssetReader document={readable} embedded renderNotice={revision => <DocumentQualityPanel key={`${document.document_code}:${revision}`} projectCode={document.project_code} documentCode={document.document_code} revision={revision} />} onEdit={() => { if (readable.can_edit) setEditing(readable); }} />{editing && readable.can_edit && <TestAssetEditor projectCode={document.project_code} initial={editing} latest={readable} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />}</>;
}

export function ProjectDocumentHeader({ document, historical, folderLabel, authorName, historyOpen, historyToggleRef, onToggleHistory, onReturnCurrent, onEdit, notice }: {
  document: HandoffDocumentDetail;
  historical: HandoffDocumentRevision | null;
  folderLabel?: string;
  authorName: string;
  historyOpen: boolean;
  historyToggleRef?: Ref<HTMLButtonElement>;
  onToggleHistory: () => void;
  onReturnCurrent: () => void;
  onEdit: () => void;
  notice?: ReactNode;
}) {
  const unknown = historical?.historical_title_unknown;
  const title = unknown ? t('历史版本') : historical?.title ?? document.title;
  return <DocumentReaderHeader title={title} summary={historical?.summary ?? document.summary} actionsLabel={t("文档操作")}
    breadcrumb={<><span className="truncate">{folderLabel ?? document.folder_name ?? t("根目录")}</span><span>/</span><span className={`shrink-0 rounded px-1.5 py-0.5 font-semibold ${kindMeta[canonicalDocumentKind(document.kind)].badge}`}>{kindMeta[canonicalDocumentKind(document.kind)].short}</span></>}
    metadata={<>
      <span>{t('第 {version} 版', { version: historical?.revision ?? document.current_revision })}</span>
      {historical && (unknown || title !== document.title) && <span className="min-w-0 [overflow-wrap:anywhere]">
        {t('当前文档名：{name}', { name: document.title })}
      </span>}
      <span>{formatDate(historical?.created_at ?? document.updated_at)} · {authorName}</span>
    </>} notice={notice}>
    {historical ? <button type="button" onClick={onReturnCurrent} className="ui-button ui-button-secondary min-w-28 justify-center">{t("返回当前版本")}</button> : document.source_kind === 'requirement' ? (
      document.source_can_edit && <a href={requirementWorkspacePath(document.project_code, { documentCode: document.document_code })} className="ui-button ui-button-secondary min-w-28 justify-center">{t("在需求页编辑")}</a>
    ) : document.can_edit && <button type="button" onClick={onEdit} className="ui-button ui-button-secondary min-w-28 justify-center">{t("编辑文档")}</button>}
    <button ref={historyToggleRef} type="button" onClick={onToggleHistory} aria-expanded={historyOpen} aria-controls="document-version-history" className="ui-button ui-button-secondary" title={historyOpen ? t("收起版本记录") : t("展开版本记录")}>{t("版本记录")}</button>
  </DocumentReaderHeader>;
}

export function locateDocumentQualityLine(container: HTMLElement | null, line: number): boolean {
  if (!container) return false;
  const nodes = container.querySelectorAll<HTMLElement>('.markdown-document [data-source-line]');
  return focusMarkdownBlock(nearestMarkdownBlock(nodes, line));
}

function DocumentTreeIcon({ library = false }: { library?: boolean }) {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-slate-400">
    {library ? <><path d="M3.5 4h3v12h-3zM8.5 4h3v12h-3zM13 4.5l2.8-.7 2.7 11.6-2.8.6z" /><path d="M3.5 7h3M8.5 7h3" /></> : <path d="M2.5 6V4.5h5l2 2h8v9h-15V6Z" />}
  </svg>;
}

function groupByParent<T>(rows: T[], parent: (row: T) => string | null) {
  const children = new Map<string | null, T[]>();
  for (const row of rows) {
    const key = parent(row);
    const siblings = children.get(key);
    if (siblings) siblings.push(row);
    else children.set(key, [row]);
  }
  return children;
}

function folderIndex(folders: HandoffFolder[]) {
  const byCode = new Map(folders.map(folder => [folder.folder_code, folder]));
  const children = groupByParent(folders, folder => folder.parent_folder_code);
  const roles = new Map<string, HandoffFolder['system_role']>();

  function role(code: string | null) {
    const path = new Set<string>();
    let current = code;
    while (current && !roles.has(current) && !path.has(current)) {
      path.add(current);
      const folder = byCode.get(current);
      if (folder?.system_role) {
        roles.set(current, folder.system_role);
        break;
      }
      current = folder?.parent_folder_code ?? null;
    }
    const value = current ? roles.get(current) ?? null : null;
    for (const item of path) roles.set(item, value);
    return value;
  }
  function descendants(code: string) {
    const seen = new Set<string>();
    if (byCode.has(code)) seen.add(code);
    for (const parent of seen) {
      for (const child of children.get(parent) ?? []) seen.add(child.folder_code);
    }
    return seen;
  }
  function canCreate(code: string | null) {
    if (!code) return true;
    const folder = byCode.get(code);
    return Boolean(folder && folder.status !== 'archived' && folder.can_create_folder !== false && !role(code));
  }
  function source(code: string | null) {
    const value = role(code);
    return value === 'requirements' || value === 'architecture' || value === 'testing';
  }
  return { byCode, children, role, descendants, canCreate, source };
}

export function handoffSystemFolderRole(folders: HandoffFolder[], folderCode: string | null) {
  return folderIndex(folders).role(folderCode);
}

export function isRequirementDocumentFolder(folders: HandoffFolder[], folderCode: string | null) {
  return handoffSystemFolderRole(folders, folderCode) === 'requirements';
}

export function canCreateHandoffSubfolder(folders: HandoffFolder[], folderCode: string | null) {
  return folderIndex(folders).canCreate(folderCode);
}

export function handoffFolderParents(folders: HandoffFolder[], editingFolder: HandoffFolder | null = null) {
  const index = folderIndex(folders);
  const excluded = editingFolder && index.descendants(editingFolder.folder_code);
  return folders.filter(folder => !excluded?.has(folder.folder_code) && folder.status !== 'archived'
    && (index.canCreate(folder.folder_code) || folder.folder_code === editingFolder?.parent_folder_code));
}

export function isSourceDocumentFolder(folders: HandoffFolder[], folderCode: string | null) {
  return folderIndex(folders).source(folderCode);
}

function isSourceDocument(document: HandoffDocumentSummary | null | undefined) {
  return document?.source_kind === 'requirement' || document?.source_kind === 'architecture' || document?.source_kind === 'testing';
}

export function handoffFolderDocuments(documents: HandoffDocumentSummary[], folders: HandoffFolder[], folderCode: string | null) {
  if (folderCode === null) return documents;
  const codes = folderIndex(folders).descendants(folderCode);
  return documents.filter(document => document.folder_code !== null && codes.has(document.folder_code));
}

export async function invalidateProjectDocumentQueries(queryClient: QueryClient, projectCode: string, documentCode?: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['handoff-library', projectCode] }),
    queryClient.invalidateQueries({ queryKey: ['project-home', projectCode] }),
    queryClient.invalidateQueries({ queryKey: projectMemoryQueryKey(projectCode) }),
    ...(documentCode ? [queryClient.invalidateQueries({ queryKey: ['handoff-document', documentCode] })] : []),
  ]);
}

export function folderUpdateInput(folder: HandoffFolder, name: string, parent: string | null) {
  return {
    ...(folder.name === name.trim() ? {} : { name: name.trim() }),
    ...(folder.parent_folder_code === parent ? {} : { parent_folder_code: parent }),
  };
}

type LibraryDialog =
  | { kind: 'folder'; current: HandoffFolder | null; parent: string | null }
  | { kind: 'document'; code?: string; folder: string | null };

function FolderForm({ projectCode, folders, current, parent, onClose, onSaved }: {
  projectCode: string; folders: HandoffFolder[]; current: HandoffFolder | null; parent: string | null;
  onClose: () => void; onSaved: (folder: HandoffFolder) => void;
}) {
  const [name, setName] = useState(current?.name ?? '');
  const [target, setTarget] = useState(parent);
  const choices = useMemo(() => handoffFolderParents(folders, current), [folders, current]);
  const dirty = target !== parent || name.trim() !== (current?.name ?? '');
  const missing = Boolean(target && !choices.some(folder => folder.folder_code === target));
  const save = useMutation({
    mutationFn: () => current
      ? updateHandoffFolder(current.folder_code, folderUpdateInput(current, name, target))
      : createHandoffFolder(projectCode, { name: name.trim(), parent_folder_code: target }),
    onSuccess: onSaved,
  });
  return <WorkspaceFormDialog title={current ? t('编辑文件夹') : t('新建文件夹')} size="default"
    description={t('选择上级文件夹，或保留在文档库根目录。')} pending={save.isPending} dirty={dirty}
    onClose={onClose} onSubmit={() => save.mutate()} submitDisabled={!dirty || !name.trim() || missing}
    submitLabel={current ? t('保存修改') : t('创建文件夹')}>
    <div className="space-y-4">
      <label className="ui-field-label block">{t('文件夹名称')}
        <input autoFocus required value={name} onChange={event => setName(event.target.value)} className="form-control mt-1.5" />
      </label>
      <label className="ui-field-label block">{t('上级文件夹')}
        <select value={target ?? ''} onChange={event => setTarget(event.target.value || null)} className="form-control mt-1.5">
          <option value="">{t('文档库根目录')}</option>
          {missing && <option disabled value={target ?? ''}>{target}</option>}
          {choices.map(folder => <option key={folder.folder_code} value={folder.folder_code}>{systemFolderName(folder)}</option>)}
        </select>
      </label>
      {missing && <p role="alert" className="ui-help">{t('该文件夹不存在或已归档，请从文档库重新选择。')}</p>}
      {save.error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{userFacingError(save.error, 'write')}</p>}
    </div>
  </WorkspaceFormDialog>;
}
