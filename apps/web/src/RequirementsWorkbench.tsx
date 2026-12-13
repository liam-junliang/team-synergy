import { useProjectAccess } from './useProjectAccess';
import { ApiError } from './apiError';
import { DraftChanges } from './DraftChanges';
import { sameDraftValue } from './draftFields';
import { projectModulesQuery } from './projectModulesQuery';
import { MarkdownEditorField } from './MarkdownEditorField';
import { DocumentDirectory } from './DocumentDirectory';
import { projectReadErrors, ProjectSyncBoundary, refreshProjectTasks, transientTaskError } from './taskRefresh';
import { STATUS_META, taskStatusLabel } from './status';
import { ErrorMessage, Field, WorkbenchError, WorkbenchLoading } from './WorkspaceFeedback';
import { t, getLocale, formatRevisionSummary } from './i18n.ts';
import { useLocale } from './useLocale';
import { skipToken, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { memo, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import {
  createRequirement,
  createRequirementDocument,
  createTask,
  getRequirementDocument,
  listFeatures,
  listRequirementDocuments,
  listRequirementTasks,
  REQUIREMENT_TASK_PAGE_SIZE,
  listRequirements,
  reviseRequirementDocument,
  updateRequirement,
  type CreateTaskInput,
  type CreateRequirementInput,
  type Feature,
  type ProjectModule,
  type Requirement,
  type RequirementAcceptanceCriterion,
  type RequirementDocumentDetail,
  type RequirementDocumentInput,
  type RequirementDocumentSummary,
  type RequirementStatus,
} from './api';
import { MarkdownDocument, handleMarkdownAnchorClick } from './MarkdownDocument';
import { DocumentReaderHeader } from './DocumentReaderHeader';
import { agentCollabWorkspacePath, designWorkspacePath, projectHomeWorkspacePath, requirementWorkspacePath, taskBoardPath, taskWorkspacePath, workspaceShareUrl, type WorkspaceRoute } from './workspaceRouting';
import { navigateWorkspace } from './workspaceNavigation';
import { useProjectDisplayNames } from './ProjectDisplayNames';
import { RequirementIdeasWorkbench, RequirementReviewPanel, RequirementTopicsWorkbench } from './RequirementDiscoveryWorkbench';
import { FormSelect } from './FormSelect';
import { WorkspaceDialog, WorkspaceFormDialog } from './WorkspaceDialog';
import { AcceptanceFields } from './AcceptanceFields';
import { prepareCriteria } from './taskContractDraft';
import { createTaskAttempt, type TaskDraftRequest } from './taskCreation';
import { TaskDraftHandoff } from './TaskDraftHandoff';
import { PROFILE_META } from './status';

// Keep Markdown parsing out of the render triggered by opening or dismissing a form.
const RequirementDocumentMarkdown = memo(MarkdownDocument);

const DOCUMENT_TEMPLATE = `# 模块需求说明

## 背景

说明当前问题和为什么需要这个模块。

## 目标

说明期望达成的业务结果。

## 范围

### 范围内

- （待补充）

### 范围外

- （待补充）

## 用户与场景

## 业务规则

## 验收策略

## 开放问题
`;

const REQUIREMENT_STATUS_LABEL: Record<RequirementStatus, string> = {
  draft: '待补充',
  clarifying: '待澄清',
  confirmed: '可拆任务',
  implementing: '执行中',
  delivered: '已完成',
  change_proposed: '有变更',
  deprecated: '已停用',
};

const DOCUMENT_REQUIREMENTS_PAGE_SIZE = 6;
const DOCUMENT_REVISIONS_PAGE_SIZE = 5;

type DocumentDialog = { mode: 'create' } | { mode: 'edit'; document: RequirementDocumentDetail };
type EntryDialog = { document?: RequirementDocumentDetail; feature?: Feature };
type TaskValues = Pick<CreateTaskInput, 'title' | 'profile' | 'acceptance'> & { requirement_codes: string[] };

function matchesModule(feature: Feature, moduleCode?: string | null) {
  return !moduleCode || !feature.module_code || feature.module_code === moduleCode;
}

export function bindRequirementFeature(requirementCode: string, featureCode: string) {
  // This is a partial update. Never replay possibly stale content, module or document fields.
  return updateRequirement(requirementCode, { feature_code: featureCode });
}

export function requirementTaskInput(requirement: Requirement, values: TaskValues): CreateTaskInput | null {
  const title = values.title.trim();
  const { rows: acceptance, valid } = prepareCriteria(values.acceptance, 'split');
  if (!requirement.feature_code || !title || !valid) return null;
  return {
    title, profile: values.profile, acceptance, source: 'requirement', feature_code: requirement.feature_code,
    requirement_code: requirement.code, requirement_codes: [...new Set([requirement.code, ...values.requirement_codes])],
  };
}

export async function requirementTaskCreated(client: QueryClient, projectCode: string, taskCode: string) {
  await refreshProjectTasks(client, projectCode, 'requirements');
  return taskWorkspacePath(projectCode, taskCode);
}

interface RequirementsProps {
  projectCode?: string;
  documentCode?: string;
  initialTab?: WorkspaceRoute['requirementsTab'];
  topicTarget?: WorkspaceRoute['topicTarget'];
  requirementTarget?: WorkspaceRoute['requirementTarget'];
  documentVersion?: WorkspaceRoute['documentVersion'];
}

function useRequirementDocument(projectCode: string, code?: string | null, revision?: number) {
  return useQuery({
    queryKey: revision === undefined ? ['requirement-document', code, projectCode] : ['requirement-document', code, projectCode, revision],
    queryFn: code && projectCode ? () => getRequirementDocument(code, projectCode, revision, 'metadata') : skipToken,
    retry: (attempt, error) => attempt < 1 && transientTaskError(error),
    refetchOnWindowFocus: code && revision === undefined ? 'always' : false,
  });
}

export function RequirementsWorkbench(props: RequirementsProps = {}) {
  if (props.documentVersion) return <DocumentVersionReader key={props.documentCode} projectCode={props.projectCode ?? ''}
    documentCode={props.documentCode} target={props.documentVersion} />;
  return <RequirementWorkspace {...props} />;
}

function DocumentVersionReader({ projectCode, documentCode, target }: {
  projectCode: string; documentCode?: string; target: NonNullable<WorkspaceRoute['documentVersion']>;
}) {
  useLocale();
  const query = useRequirementDocument(projectCode, target === 'invalid' ? null : documentCode,
    target === 'invalid' ? undefined : target.revision);
  const document = query.isSuccess && query.data.code === documentCode && query.data.project_code === projectCode
    ? query.data : undefined;
  const valid = target !== 'invalid' && !!documentCode && !!projectCode;
  const version = valid ? document?.revisions.find(row => row.revision === target.revision) : undefined;
  const taskLink = target !== 'invalid' && target.taskCode && projectCode
    ? <a className="ui-button ui-button-secondary" href={taskWorkspacePath(projectCode, target.taskCode)}>{t('返回任务')}</a> : null;
  const currentLink = <a className="ui-button ui-button-secondary"
    href={requirementWorkspacePath(projectCode, { tab: 'documents', documentCode: document?.code })}>
    {t(document ? '查看当前版本' : '返回需求文档')}
  </a>;
  const missingVersion = query.error instanceof ApiError && query.error.code === 'requirement_document_revision_not_found';
  if (valid && query.isLoading) return <WorkbenchLoading label={t('正在读取需求文档…')} />;
  if (!version || typeof version.content !== 'string' || !document) return (
    <main className="m-auto max-w-xl p-6 text-center" role="alert">
      <h1 className="ui-page-title">{t('无法打开指定的文档版本')}</h1>
      <p className="ui-page-description">{t(query.isError && !missingVersion ? '读取失败，请重试或检查当前项目权限。' : '请核对文档链接和版本号。')}</p>
      <div className="mt-4 flex flex-wrap justify-center gap-2">
        {taskLink}{currentLink}
        {query.isError && !missingVersion && <button type="button" className="ui-button ui-button-primary" onClick={() => void query.refetch()}>{t('重试')}</button>}
      </div>
    </main>
  );
  const historical = version.revision !== document.current_revision;
  const versionTitle = historical ? version.title ?? t('历史版本') : document.title;
  return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-white" onClick={handleMarkdownAnchorClick}>
    <DocumentReaderHeader heading="h1" title={versionTitle} actionsLabel={t('文档操作')}
      breadcrumb={<><span>{t('需求文档')}</span><span aria-hidden="true">/</span><span>{t('版本正文')}</span></>}
      metadata={<>
        <strong className="rounded bg-cyan-50 px-2 py-1 text-cyan-800">{t('第 {version} 版 · 只读', { version: version.revision })}</strong>
        {historical && <span>{t('当前为第 {version} 版', { version: document.current_revision })}</span>}
        {historical && document.title !== version.title && <span className="min-w-0 [overflow-wrap:anywhere]">
          {t('当前文档名：{name}', { name: document.title })}
        </span>}
        <time dateTime={version.created_at}>{new Date(version.created_at).toLocaleString(getLocale())}</time>
        <code className="break-all">{document.code}</code>
      </>}>
      {taskLink}{currentLink}
    </DocumentReaderHeader>
    <article className="mx-auto max-w-[920px] px-4 py-6 sm:px-6 lg:px-8">
      {version.change_summary && <p className="ui-help mb-6 border-l-2 border-cyan-500 pl-3 [overflow-wrap:anywhere]">
        {t('本次修改')} · {formatRevisionSummary(version)}
      </p>}
      <RequirementDocumentMarkdown content={version.content} />
    </article>
  </main>;
}

function RequirementWorkspace({ projectCode, documentCode, topicTarget, requirementTarget, initialTab = 'ideas' }: RequirementsProps) {
  useLocale();
  const activeProjectCode = projectCode ?? '';
  const { canWrite, canManage, keepWriteDraft, keepManageDraft } = useProjectAccess(activeProjectCode);
  const queryClient = useQueryClient();
  const [documentSearch, setDocumentSearch] = useState('');
  const [requirementSearch, setRequirementSearch] = useState('');
  const [selectedDocumentCode, setSelectedDocumentCode] = useState<string | null>(documentCode ?? null);
  const [documentDialog, setDocumentDialog] = useState<DocumentDialog | null>(null);
  const [entryDialog, setEntryDialog] = useState<EntryDialog | null>(null);
  const [bindingDialog, setBindingDialog] = useState<Requirement | null>(null);
  const [taskDialog, setTaskDialog] = useState<Requirement | null>(null);
  const [savedDestination, setSavedDestination] = useState<string | null>(null);
  // Navigate after the successful editor has unmounted and released its unsaved-change guard.
  useEffect(() => {
    if (!savedDestination) return;
    setSavedDestination(null);
    navigateWorkspace(savedDestination);
  }, [savedDestination]);
  const [notice, setNotice] = useState<{ message: string; parameters?: Record<string, string | number>; requirement?: Requirement } | null>(null);

  useEffect(() => {
    if (documentCode) setSelectedDocumentCode(documentCode);
  }, [documentCode]);

  const needsDeliveryData = initialTab === 'documents' || initialTab === 'checklist';
  const documentsQuery = useQuery({
    queryKey: ['requirement-documents', activeProjectCode],
    queryFn: () => listRequirementDocuments(activeProjectCode),
    enabled: needsDeliveryData && Boolean(activeProjectCode),
  });
  const featuresQuery = useQuery({
    queryKey: ['features', activeProjectCode],
    queryFn: () => listFeatures(activeProjectCode),
    enabled: needsDeliveryData && Boolean(activeProjectCode),
  });
  const modulesQuery = useQuery({
    ...projectModulesQuery(activeProjectCode),
    enabled: needsDeliveryData && Boolean(activeProjectCode),
  });
  const requirementsQuery = useQuery({
    queryKey: ['requirements', activeProjectCode],
    queryFn: () => listRequirements(activeProjectCode),
    enabled: needsDeliveryData && Boolean(activeProjectCode),
  });

  const documents = useMemo(() => (documentsQuery.data ?? []).filter(item => item.project_code === activeProjectCode),
    [documentsQuery.data, activeProjectCode]);
  const requirements = requirementsQuery.data ?? [];
  const projectModules = (modulesQuery.data ?? []).filter(item => item.project_code === activeProjectCode);
  const modules = projectModules.filter(item => item.status !== 'archived');
  const features = useMemo(() => (featuresQuery.data ?? []).filter(item =>
    item.project_code === activeProjectCode && item.status !== 'archived'), [activeProjectCode, featuresQuery.data]);
  const featureOptions = useMemo(() => ({
    byCode: new Map(features.map(item => [item.code, item])),
    moduleCodes: new Set(features.map(item => item.module_code ?? null)),
  }), [features]);
  const sources = documents.filter(item => item.state !== 'archived');
  const canAddEntry = canWrite && Boolean(modules.length || features.length || sources.length);
  const featureContext = canWrite && !requirementTarget && initialTab === 'checklist' && typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search).get('feature') : null;
  const suggestedFeature = featureContext ? featureOptions.byCode.get(featureContext) : undefined;
  const filteredDocuments = useMemo(() => {
    const needle = documentSearch.trim().toLocaleLowerCase();
    if (!needle) return documents;
    return documents.filter((document) => [
      document.code,
      document.module_key,
      document.title,
      document.summary,
      ...document.keywords,
    ].join(' ').toLocaleLowerCase().includes(needle));
  }, [documents, documentSearch]);
  const groupedDocuments = useMemo(() => {
    const groups = new Map<string, RequirementDocumentSummary[]>();
    for (const document of filteredDocuments) {
      const current = groups.get(document.module_key) ?? [];
      current.push(document);
      groups.set(document.module_key, current);
    }
    return [...groups.entries()];
  }, [filteredDocuments]);
  const requested = documentCode ?? selectedDocumentCode;
  const missingDocument = Boolean(requested && !documents.some(document => document.code === requested));
  const selectedDocumentCodeFromList = requested ?? filteredDocuments[0]?.code;
  const detailQuery = useRequirementDocument(activeProjectCode,
    initialTab === 'documents' && !missingDocument ? selectedDocumentCodeFromList : undefined);
  const matches = detailQuery.data?.code === selectedDocumentCodeFromList && detailQuery.data?.project_code === activeProjectCode;
  const detailRead = projectReadErrors([detailQuery]);
  const readable = !missingDocument && matches && !detailRead.failed ? detailQuery.data : undefined;
  const selectedDocument = readable && {
    ...readable, can_edit: canWrite && readable.can_edit && !detailRead.retry && readable.state === 'active',
  };
  const keepEditor = keepWriteDraft && (documentDialog?.mode === 'create' || (documentDialog?.mode === 'edit'
    && readable?.can_edit && readable.state === 'active' && readable.code === documentDialog.document.code));
  useEffect(() => {
    if (documentDialog && !keepEditor) setDocumentDialog(null);
  }, [documentDialog, keepEditor]);

  const createDocumentMutation = useMutation({
    mutationFn: (input: RequirementDocumentInput) => createRequirementDocument(activeProjectCode, input),
    onSuccess: (document) => {
      void invalidateRequirementDocumentQueries(queryClient, activeProjectCode, document.code);
      setSelectedDocumentCode(document.code);
      setDocumentDialog(null);
      setSavedDestination(requirementWorkspacePath(activeProjectCode, { documentCode: document.code }));
    },
  });
  const reviseDocumentMutation = useMutation({
    mutationFn: ({ documentCode: code, input }: { documentCode: string; input: RequirementDocumentInput }) => reviseRequirementDocument(code, input),
    onError: error => {
      if (error instanceof ApiError && (error.code === 'requirement_document_revision_conflict'
        || error.status === 403 || error.status === 404)) void detailQuery.refetch();
    },
    onSuccess: (document) => {
      void invalidateRequirementDocumentQueries(queryClient, activeProjectCode, document.code);
      setDocumentDialog(null);
    },
  });
  const createEntryMutation = useMutation({
    mutationFn: createRequirement,
    onSuccess: (requirement) => {
      void queryClient.invalidateQueries({ queryKey: ['requirements', activeProjectCode] });
      if (requirement.document_code) void queryClient.invalidateQueries({ queryKey: ['requirement-document', requirement.document_code] });
      setEntryDialog(null);
      setRequirementSearch('');
      setNotice({ message: "需求项「{title}」已加入清单", parameters: { title: requirement.title }, requirement });
    },
  });
  const bindMutation = useMutation({
    mutationFn: ({ requirement, feature }: { requirement: Requirement; feature: Feature }) =>
      bindRequirementFeature(requirement.code, feature.code),
    onSuccess: (requirement) => {
      void queryClient.invalidateQueries({ queryKey: ['requirements', activeProjectCode] });
      if (requirement.document_code) void queryClient.invalidateQueries({ queryKey: ['requirement-document', requirement.document_code] });
      setBindingDialog(null);
      setNotice({ message: "需求项「{title}」已绑定功能", parameters: { title: requirement.title }, requirement });
      openTask(requirement);
    },
  });
  const createTaskMutation = useMutation({
    mutationFn: createTask,
    onSuccess: async task => {
      const path = await requirementTaskCreated(queryClient, activeProjectCode, task.code);
      setTaskDialog(null);
      setSavedDestination(path);
    },
  });

  function openTask(requirement: Requirement) {
    if (!canManage) return;
    createTaskMutation.reset();
    setTaskDialog(requirement);
  }

  function openBinding(requirement: Requirement) {
    if (!canManage) return;
    bindMutation.reset();
    setBindingDialog(requirement);
  }

  function openEntry() {
    if (!canAddEntry) return;
    createEntryMutation.reset();
    const onlyFeature = !sources.length && !modules.length && features.length === 1 ? features[0] : undefined;
    setEntryDialog({ feature: suggestedFeature ?? onlyFeature });
  }

  function submitDocument(input: RequirementDocumentInput) {
    if (!documentDialog) return;
    if (documentDialog.mode === 'create') createDocumentMutation.mutate(input);
    else reviseDocumentMutation.mutate({
      documentCode: documentDialog.document.code, input,
    });
  }

  function selectDocument(code: string) {
    setSelectedDocumentCode(code);
    navigateWorkspace(requirementWorkspacePath(activeProjectCode, { documentCode: code }));
  }

  async function shareDocument(document: RequirementDocumentDetail) {
    const shareUrl = workspaceShareUrl(requirementWorkspacePath(activeProjectCode, { documentCode: document.code }), window.location.origin);
    await navigator.clipboard.writeText(shareUrl);
    setNotice({ message: "文档链接已复制，项目成员登录后可直接打开" });
  }

  if (!activeProjectCode) return <WorkbenchError error={t("缺少项目编码")} />;
  const { failed, retry } = projectReadErrors(needsDeliveryData
    ? [documentsQuery, featuresQuery, modulesQuery, requirementsQuery] : []);
  const retryDetail = initialTab === 'documents' && detailRead.retry;
  const resync = retry && retryDetail ? () => { retry(); retryDetail(); } : retry || retryDetail || undefined;
  if (needsDeliveryData) {
    if (documentsQuery.isLoading || featuresQuery.isLoading || modulesQuery.isLoading || requirementsQuery.isLoading) return <WorkbenchLoading label={t("正在加载需求工作台…")} />;
    if (failed) return <WorkbenchError error={failed.error} retry={failed.refetch} />;
  }

  const generatedTasks = requirements.reduce((sum, requirement) => sum + (requirement.task_count ?? 0), 0);
  return (
    <ProjectSyncBoundary retry={resync}>
    <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50">
      <section className="mx-auto max-w-[1616px] p-5 lg:p-7">
        <header className="mb-5 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="ui-page-title">{t("项目需求")}</h1>
            <p className="ui-page-description">{t("从零散想法进入议题讨论与决策，再沉淀需求文档和需求项。")}</p>
          </div>
          {canWrite && initialTab === 'documents' && documents.length > 0 && modules.length > 0 && (
            <button type="button" onClick={() => { createDocumentMutation.reset(); setDocumentDialog({ mode: 'create' }); }} className="ui-button ui-button-primary">
              <UploadToolIcon />{t("上传 / 新建文档")}
            </button>
          )}
        </header>

        <div className="mb-4 flex min-w-0 items-center justify-between gap-3 border-b border-slate-200">
          <nav className="flex min-w-0 flex-1 gap-4 overflow-x-auto sm:gap-6" aria-label={t("需求工作台视图")}>
            <a href={requirementWorkspacePath(activeProjectCode, { tab: 'ideas' })} className={`shrink-0 whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-bold ${initialTab === 'ideas' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{t("想法")}</a>
            <a href={requirementWorkspacePath(activeProjectCode, { tab: 'topics' })} className={`shrink-0 whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-bold ${initialTab === 'topics' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{t("需求议题")}</a>
            <a href={requirementWorkspacePath(activeProjectCode, { tab: 'documents' })} className={`shrink-0 whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-bold ${initialTab === 'documents' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{t("需求文档")}{documentsQuery.isSuccess && <span className="ml-1 text-xs font-medium text-slate-400">{documents.length}</span>}</a>
            <a href={requirementWorkspacePath(activeProjectCode, { tab: 'checklist' })} className={`shrink-0 whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-bold ${initialTab === 'checklist' ? 'border-cyan-600 text-cyan-700' : 'border-transparent text-slate-500 hover:text-slate-800'}`}>{t("需求清单")}{requirementsQuery.isSuccess && <span className="ml-1 text-xs font-medium text-slate-400">{requirements.length}</span>}</a>
          </nav>
          {requirementsQuery.isSuccess && <div className="hidden shrink-0 text-xs text-slate-400 sm:block">{t("关联任务 {count} 个", { count: generatedTasks })}</div>}
        </div>

        {notice && <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          <span className="min-w-0 basis-full break-words sm:flex-1">{t(notice.message, notice.parameters)}</span>
          {notice.requirement && canManage && (initialTab !== 'checklist' || requirements.length > 1) && <RequirementAction projectCode={activeProjectCode}
            requirement={requirements.find(item => item.code === notice.requirement?.code) ?? notice.requirement}
            featureOptions={featureOptions} onBind={openBinding} onCreateTask={openTask} />}
          {notice.requirement && initialTab !== 'checklist' && !canManage && canWrite && <span>{t("请项目负责人或管理员拆解并分派任务。")}</span>}
          {notice.requirement && initialTab !== 'checklist' && <a className="ui-next-action" href={requirementWorkspacePath(activeProjectCode, { tab: 'checklist' })}>{t("查看需求清单")}</a>}
          <button type="button" onClick={() => setNotice(null)} className="ui-button ui-button-secondary ui-button-compact">{t("关闭")}</button>
        </div>}

        {initialTab === 'ideas' ? (
          <RequirementIdeasWorkbench projectCode={activeProjectCode} />
        ) : initialTab === 'topics' ? (
          <RequirementTopicsWorkbench key={topicTarget === 'invalid' ? 'invalid' : topicTarget?.code} projectCode={activeProjectCode} topicTarget={topicTarget} />
        ) : initialTab === 'documents' ? (
          <DocumentLibrary
            projectCode={activeProjectCode}
            hasModules={modules.length > 0}
            canManage={canManage}
            canWrite={canWrite}
            documents={documents}
            groupedDocuments={groupedDocuments}
            search={documentSearch}
            selectedDocumentCode={selectedDocumentCodeFromList}
            selectedDocument={selectedDocument}
            loadingDetail={detailQuery.isLoading}
            missing={missingDocument || (detailQuery.isSuccess && !matches)}
            detailError={detailRead.failed}
            onSearch={setDocumentSearch}
            onSelect={selectDocument}
            onCreate={() => { createDocumentMutation.reset(); setDocumentDialog({ mode: 'create' }); }}
            onEdit={(document) => { reviseDocumentMutation.reset(); setDocumentDialog({ mode: 'edit', document }); }}
            onShare={(document) => void shareDocument(document)}
            onCreateEntry={(document) => { createEntryMutation.reset(); setEntryDialog({ document }); }}
          />
        ) : (
          <RequirementTable
            target={requirementTarget}
            projectCode={activeProjectCode}
            canWrite={canWrite}
            canManage={canManage}
            canAddEntry={canAddEntry}
            featureOptions={featureOptions}
            suggestedFeature={suggestedFeature}
            documents={documents}
            requirements={requirements}
            search={requirementSearch}
            onSearch={setRequirementSearch}
            onCreate={openEntry}
            onBind={openBinding}
            onCreateTask={openTask}
          />
        )}
      </section>

      {keepEditor && documentDialog && (
        <RequirementDocumentEditor
          key={documentDialog.mode === 'create' ? 'create-document' : `edit-${documentDialog.document.code}-${documentDialog.document.current_revision}`}
          mode={documentDialog.mode}
          initial={documentDialog.mode === 'edit' ? documentDialog.document : undefined}
          latest={readable}
          modules={projectModules}
          pending={createDocumentMutation.isPending || reviseDocumentMutation.isPending}
          error={documentDialog.mode === 'create' ? createDocumentMutation.error : reviseDocumentMutation.error}
          onRefresh={() => void detailQuery.refetch()}
          onMerged={reviseDocumentMutation.reset}
          onClose={() => setDocumentDialog(null)}
          onSubmit={submitDocument}
        />
      )}

      {keepWriteDraft && entryDialog && (
        <RequirementEntryDialog
          initialDocument={entryDialog.document}
          initialFeature={entryDialog.feature}
          documents={sources}
          modules={modules}
          features={features}
          canManage={keepManageDraft}
          pending={createEntryMutation.isPending}
          error={createEntryMutation.error}
          onClose={() => setEntryDialog(null)}
          onSubmit={(input) => createEntryMutation.mutate(input)}
        />
      )}

      {keepManageDraft && bindingDialog && (
        <RequirementBindingDialog
          projectCode={activeProjectCode}
          requirement={bindingDialog}
          features={features.filter(feature => matchesModule(feature, bindingDialog.module_code))}
          suggestedFeature={suggestedFeature}
          pending={bindMutation.isPending}
          error={bindMutation.error}
          onClose={() => setBindingDialog(null)}
          onSubmit={feature => bindMutation.mutate({ requirement: bindingDialog, feature })}
        />
      )}

      {keepManageDraft && taskDialog && (
        <RequirementTaskDialog
          projectCode={activeProjectCode}
          requirement={taskDialog}
          requirements={requirements}
          pending={createTaskMutation.isPending}
          error={createTaskMutation.error}
          onClose={() => setTaskDialog(null)}
          onSubmit={(input) => createTaskMutation.mutate(input)}
        />
      )}
    </main>
    </ProjectSyncBoundary>
  );
}

export async function invalidateRequirementDocumentQueries(queryClient: QueryClient, projectCode: string, documentCode: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['requirement-documents', projectCode] }),
    queryClient.invalidateQueries({ queryKey: ['requirement-document', documentCode] }),
    queryClient.invalidateQueries({ queryKey: ['handoff-library', projectCode] }),
    queryClient.invalidateQueries({ queryKey: ['handoff-document', documentCode] }),
  ]);
}

function DocumentLibrary({ projectCode, hasModules, canManage, canWrite, documents, groupedDocuments, search, selectedDocumentCode, selectedDocument, loadingDetail, missing, detailError, onSearch, onSelect, onCreate, onEdit, onShare, onCreateEntry }: {
  projectCode: string;
  hasModules: boolean;
  canManage: boolean;
  canWrite: boolean;
  documents: RequirementDocumentSummary[];
  groupedDocuments: Array<[string, RequirementDocumentSummary[]]>;
  search: string;
  selectedDocumentCode?: string | null;
  selectedDocument?: RequirementDocumentDetail;
  loadingDetail: boolean;
  missing: boolean;
  detailError?: { error: unknown; refetch: () => void };
  onSearch: (value: string) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onEdit: (document: RequirementDocumentDetail) => void;
  onShare: (document: RequirementDocumentDetail) => void;
  onCreateEntry: (document: RequirementDocumentDetail) => void;
}) {
  return (
    <div className="grid items-start gap-4 xl:min-h-[720px] xl:grid-cols-[320px_minmax(0,1fr)]">
      <DocumentDirectory label={t("需求文档目录列表")} count={documents.length} selected={selectedDocumentCode}>
        <div className="shrink-0 border-b border-slate-200 p-4">
          <h2 className="font-bold text-slate-900">{t("需求文档")}</h2>
          <p className="mt-1 text-xs leading-5 text-slate-500">{t("文档统一归集在文档库「需求文档」目录，可在此直接阅读与编辑。")}</p>
          <input aria-label={t("搜索需求文档")} value={search} onChange={(event) => onSearch(event.target.value)} placeholder={t("搜索标题、模块或关键词")} className="mt-3 h-8 w-full rounded-lg border border-slate-200 bg-white px-3 !text-[12px] !font-medium !leading-4 text-slate-700 shadow-sm outline-none transition placeholder:!text-[12px] placeholder:!font-medium placeholder:text-slate-500 placeholder:opacity-100 focus:border-cyan-400 focus:ring-2 focus:ring-cyan-100" />
        </div>
        <div aria-label={t("需求文档目录列表")} className="scroll-region min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {groupedDocuments.map(([moduleKey, moduleDocuments]) => (
            <section key={moduleKey} className="mb-3 last:mb-0">
              <div className="flex items-center justify-between px-2 py-2"><h3 className="text-[11px] font-bold uppercase tracking-[0.12em] text-slate-400">{moduleKey}</h3><span className="text-[11px] text-slate-300">{moduleDocuments.length}</span></div>
              <div className="space-y-1">
                {moduleDocuments.map((document) => (
                  <button type="button" key={document.code} data-document-choice aria-current={selectedDocumentCode === document.code ? 'page' : undefined} onClick={() => onSelect(document.code)} className={`block w-full rounded-xl px-3 py-3 text-left transition ${selectedDocumentCode === document.code ? 'bg-cyan-50 ring-1 ring-inset ring-cyan-200' : 'hover:bg-slate-50'}`}>
                    <div className="flex items-center justify-between gap-2"><code className="text-[10px] font-bold text-cyan-700">{document.code}</code><span className="text-[10px] text-slate-400">r{document.current_revision}</span></div>
                    <div className="mt-2 text-sm font-bold text-slate-900">{document.title}</div>
                    <p className="mt-1 line-clamp-2 text-xs leading-5 text-slate-500">{document.summary}</p>
                    <div className="mt-2 text-[10px] text-slate-400">{new Date(document.updated_at).toLocaleDateString(getLocale())}</div>
                  </button>
                ))}
              </div>
            </section>
          ))}
          {groupedDocuments.length === 0 && <div className="px-5 py-16 text-center text-sm text-slate-400">{documents.length ? t("没有匹配的需求文档") : t("尚未上传需求文档")}</div>}
        </div>
      </DocumentDirectory>

      <section className="min-w-0 overflow-clip rounded-xl border border-slate-200 bg-white shadow-sm">
        {loadingDetail && <WorkbenchLoading label={t("正在读取需求文档…")} />}
        {missing && <div className="px-5 py-16 text-center" role="status">
          <h3 className="text-sm font-semibold text-slate-800">{t('当前项目中找不到这份文档')}</h3>
          <p className="ui-help mt-2">{t('请核对链接，或从目录选择其他文档。')}</p>
        </div>}
        {detailError && <WorkbenchError error={detailError.error} retry={detailError.refetch} />}
        {selectedDocument && <RequirementDocumentReader document={selectedDocument} onEdit={() => onEdit(selectedDocument)} onShare={() => onShare(selectedDocument)} onCreateEntry={() => onCreateEntry(selectedDocument)} />}
        {!selectedDocumentCode && (canWrite && !hasModules
          ? <div className="grid min-h-80 place-content-center p-6 text-center">
              <h2 className="font-bold text-slate-900">{t("需求文档需要归属模块")}</h2>
              <p className="ui-help mt-2">{canManage ? t("先创建模块，再上传或编写需求文档。") : t("请联系项目负责人或管理员创建模块。")}</p>
              {canManage && <a className="ui-button ui-button-primary mx-auto mt-4" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t("前往功能模块")}</a>}
            </div>
          : <EmptyLibrary canWrite={canWrite} onCreate={onCreate} />)}
      </section>
    </div>
  );
}

function RequirementDocumentReader({ document, onEdit, onShare, onCreateEntry }: {
  document: RequirementDocumentDetail;
  onEdit: () => void;
  onShare: () => void;
  onCreateEntry: () => void;
}) {
  const { memberName } = useProjectDisplayNames();
  const { canWrite, canManage } = useProjectAccess(document.project_code);
  const [requirementsPage, setRequirementsPage] = useState(1);
  const [revisionsPage, setRevisionsPage] = useState(1);

  useEffect(() => {
    setRequirementsPage(1);
    setRevisionsPage(1);
  }, [document.code]);

  const requirementsPageCount = Math.max(1, Math.ceil(document.linked_requirements.length / DOCUMENT_REQUIREMENTS_PAGE_SIZE));
  const activeRequirementsPage = Math.min(requirementsPage, requirementsPageCount);
  const visibleRequirements = document.linked_requirements.slice(
    (activeRequirementsPage - 1) * DOCUMENT_REQUIREMENTS_PAGE_SIZE,
    activeRequirementsPage * DOCUMENT_REQUIREMENTS_PAGE_SIZE,
  );
  const newestRevisions = useMemo(
    () => [...document.revisions].sort((left, right) => right.revision - left.revision),
    [document.revisions],
  );
  const revisionsPageCount = Math.max(1, Math.ceil(newestRevisions.length / DOCUMENT_REVISIONS_PAGE_SIZE));
  const activeRevisionsPage = Math.min(revisionsPage, revisionsPageCount);
  const visibleRevisions = newestRevisions.slice(
    (activeRevisionsPage - 1) * DOCUMENT_REVISIONS_PAGE_SIZE,
    activeRevisionsPage * DOCUMENT_REVISIONS_PAGE_SIZE,
  );
  const outline = document.outline ?? [];
  const chapters = outline.length > 0 && <ol className="mt-3 space-y-2">
    {outline.map((item, index) => (
      <li key={`${item.anchor}-${index}`} className={`${item.level > 2 ? 'pl-3' : ''}`}>
        <a href={`#${item.anchor}`} className="block break-words rounded-md px-2 py-1 text-xs leading-5 text-slate-500 hover:bg-cyan-50 hover:text-cyan-700">
          {item.title}
        </a>
      </li>
    ))}
  </ol>;
  const owner = memberName(document.owner_code);
  const updated = new Date(document.updated_at).toLocaleString(getLocale());

  return (
    <article className="min-w-0" onClick={handleMarkdownAnchorClick}>
      <DocumentReaderHeader title={document.title} summary={document.summary} actionsLabel={t('文档操作')}
        breadcrumb={<><span className="min-w-0 break-words">{document.module_key}</span><span>/</span><span className="shrink-0 rounded bg-cyan-100 px-1.5 py-0.5 font-semibold text-cyan-700">doc</span></>}
        metadata={<><code className="break-all">{document.code}</code><span>{t('当前为第 {version} 版', { version: document.current_revision })}</span>{document.keywords.map(keyword => <span key={keyword} className="rounded-full bg-cyan-50 px-2.5 py-1 text-xs font-semibold text-cyan-700">#{keyword}</span>)}</>}>
        <button type="button" onClick={onShare} className="ui-button ui-button-secondary"><ShareToolIcon />{t("复制分享链接")}</button>
        {document.can_edit && (canWrite && <button type="button" onClick={onEdit} className="ui-button ui-button-secondary"><EditToolIcon />{t("编辑文档")}</button>)}
        {canWrite && <button type="button" onClick={onCreateEntry} className="ui-button ui-button-strong"><ExtractToolIcon />{t("提炼需求项")}</button>}
      </DocumentReaderHeader>

      <div className="grid gap-8 px-4 py-5 sm:px-6 lg:grid-cols-[190px_minmax(0,1fr)] lg:px-8 lg:py-7">
        <aside className="hidden lg:block">
          <div className="sticky top-[calc(var(--document-reader-header-height,0px)+1rem)] text-xs leading-5 text-slate-500">
            {chapters && <div className="mb-5 border-b border-slate-200 pb-4">
              <h3 className="font-bold tracking-wider">{t("本文目录")}</h3>
              {chapters}
            </div>}
            <div>{t("维护人")}</div>
            <strong title={t("用户编码：{0}", { "0": document.owner_code })} className="break-words font-semibold text-slate-600">{owner}</strong>
            <div className="mt-3">{t("最近更新")}</div><div className="text-slate-600">{updated}</div>
          </div>
        </aside>
        <div className="min-w-0">
          {outline.length > 1 && <details className="mb-4 lg:hidden">
            <summary className="ui-field-label cursor-pointer">{t("本文目录")}</summary>
            {chapters}
          </details>}
          <RequirementDocumentMarkdown content={document.content} outline={document.outline ?? undefined} />
          <div className="ui-help mt-5 flex flex-wrap gap-x-4 gap-y-1 lg:hidden">
            <span className="break-words">{t("维护人")} · {owner}</span><span>{t("最近更新")} · {updated}</span>
          </div>
          <div className="mt-6"><RequirementReviewPanel canWrite={canWrite} canManage={canManage} documentCode={document.code} currentRevision={document.current_revision} /></div>

          <section className="mt-10 border-t border-slate-200 pt-8">
            <div className="flex flex-wrap items-end justify-between gap-3"><div><h3 className="mt-1 text-xl font-bold text-slate-950">{t("从本文档提炼的需求项")}</h3></div><span className="text-xs text-slate-400">{t("{0} 条", { "0": document.linked_requirements.length })}</span></div>
            {document.linked_requirements.length ? <>
              <div className="scroll-region mt-4 max-h-96 overflow-y-auto overscroll-contain pr-2">
                <div className="grid gap-2 sm:grid-cols-2">{visibleRequirements.map((requirement) => <a href={requirementWorkspacePath(document.project_code, { requirementCode: requirement.requirement_code })} key={requirement.requirement_code} className="rounded-xl border border-slate-200 bg-slate-50 p-4 hover:border-cyan-300"><div className="flex items-start justify-between gap-2"><code className="text-xs font-bold text-cyan-700">{requirement.requirement_code}</code><span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-500 ring-1 ring-slate-200">{t(REQUIREMENT_STATUS_LABEL[requirement.state])}</span></div><div className="mt-2 text-sm font-semibold text-slate-800">{requirement.title}</div></a>)}</div>
              </div>
              <CollectionPager label={t("需求项分页")} page={activeRequirementsPage} pageCount={requirementsPageCount} pageSize={DOCUMENT_REQUIREMENTS_PAGE_SIZE} total={document.linked_requirements.length} onChange={setRequirementsPage} />
            </> : <div className="mt-4 rounded-xl border border-dashed border-slate-300 px-5 py-6 text-center text-sm text-slate-400">{t("还没有需求项。可由成员或 Agent 阅读文档后，把独立、可验收的内容提炼到需求清单。")}</div>}
          </section>

          <section className="mt-8 border-t border-slate-200 pt-8">
            <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-lg font-bold text-slate-900">{t("修改记录")}</h3><span className="text-xs text-slate-400">{t("最新版本在前 · 历史内容保留")}</span></div>
            <div className="scroll-region mt-3 max-h-96 overflow-y-auto overscroll-contain pr-2">
              <div className="space-y-2">{visibleRevisions.map(revision => (
                <div key={revision.revision} className={`grid gap-2 rounded-xl border px-4 py-3 sm:grid-cols-[80px_minmax(0,1fr)_auto] ${revision.revision === document.current_revision ? 'border-cyan-200 bg-cyan-50/50' : 'border-slate-200'}`}>
                  <strong className="text-sm text-slate-800">r{revision.revision}</strong>
                  <div>
                    <div className="text-sm text-slate-700 [overflow-wrap:anywhere]">{formatRevisionSummary(revision)}</div>
                    <div title={t('用户编码：{0}', { '0': revision.created_by })} className="mt-1 text-xs text-slate-500">{memberName(revision.created_by)}</div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
                    <time className="text-xs text-slate-500">{new Date(revision.created_at).toLocaleString(getLocale())}</time>
                    <a className="ui-next-action" href={requirementWorkspacePath(document.project_code, { documentCode: document.code, revision: revision.revision })}>
                      {t('查看第 {version} 版正文', { version: revision.revision })}
                    </a>
                  </div>
                </div>
              ))}</div>
            </div>
            <CollectionPager label={t("版本记录分页")} page={activeRevisionsPage} pageCount={revisionsPageCount} pageSize={DOCUMENT_REVISIONS_PAGE_SIZE} total={newestRevisions.length} onChange={setRevisionsPage} />
          </section>
        </div>
      </div>
    </article>
  );
}

function CollectionPager({ label, page, pageCount, pageSize, total, onChange }: {
  label: string;
  page: number;
  pageCount: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}) {
  const start = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const end = Math.min(page * pageSize, total);
  return (
    <nav aria-label={label} className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3 text-xs text-slate-400">
      <span>{t("显示 {0}–{1} / {2}", { "0": start, "1": end, "2": total })}</span>
      <div className="flex items-center gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={page <= 1} onClick={() => onChange(page - 1)}>{t("上一页")}</button>
        <span className="min-w-20 text-center text-slate-500">{t("第 {0} / {1} 页", { "0": page, "1": pageCount })}</span>
        <button type="button" className="ui-button ui-button-secondary" disabled={page >= pageCount} onClick={() => onChange(page + 1)}>{t("下一页")}</button>
      </div>
    </nav>
  );
}

interface RequirementActions {
  projectCode: string;
  featureOptions: { byCode: Map<string, Feature>; moduleCodes: Set<string | null> };
  onBind: (requirement: Requirement) => void;
  onCreateTask: (requirement: Requirement) => void;
}

function RequirementAction({ projectCode, requirement, featureOptions, onBind, onCreateTask }: RequirementActions & { requirement: Requirement }) {
  if (requirement.feature_code && featureOptions.byCode.has(requirement.feature_code)) {
    return <button type="button" onClick={() => onCreateTask(requirement)} className="ui-button ui-button-strong">{t("拆成任务")}</button>;
  }
  const { moduleCodes } = featureOptions;
  if (moduleCodes.has(null) || (requirement.module_code ? moduleCodes.has(requirement.module_code) : moduleCodes.size > 0)) {
    return <button type="button" onClick={() => onBind(requirement)} className="ui-button ui-button-secondary">{t("绑定功能")}</button>;
  }
  return <a href={projectHomeWorkspacePath(projectCode, 'structure')} className="ui-next-action">{t("先建功能")}</a>;
}

function RequirementTasks({ projectCode, code, count, initiallyOpen }: {
  projectCode: string; code: string; count: number; initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [page, setPage] = useState(1);
  const tasks = useQuery({
    queryKey: ['tasks', projectCode, 'requirement', code, page],
    queryFn: ({ signal }) => listRequirementTasks(projectCode, code, page, signal),
    enabled: open, retry: false,
  });
  const rows = tasks.isSuccess ? tasks.data.items : [];
  const total = tasks.isSuccess ? tasks.data.total : count;
  const pages = Math.max(1, Math.ceil(total / REQUIREMENT_TASK_PAGE_SIZE));
  const unsupported = tasks.error instanceof ApiError && tasks.error.code === 'task_filter_not_supported';
  return <div className="min-w-0 md:col-span-full">
    <button type="button" className="ui-next-action text-xs" aria-expanded={open}
      onClick={() => setOpen(!open)}>{t('关联任务 {count} 个', { count: total })}<span aria-hidden="true">{open ? '▴' : '▾'}</span></button>
    {open && <div className="mt-2 rounded-lg bg-slate-50 px-4 py-2 text-sm">
      {tasks.isPending ? <p role="status" className="ui-help">{t('正在读取关联任务…')}</p>
        : tasks.error ? <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-rose-800">
          {t(unsupported ? '暂时无法确认需求关联，请更新平台服务。' : '暂时无法加载任务，请检查连接。')}
          <button type="button" className="ui-button ui-button-secondary ui-button-compact" onClick={() => void tasks.refetch()}>{t('重试')}</button>
        </div>
          : !rows.length ? <div role="status" className="ui-help">
            {t('此页已没有关联任务。')}
            {page > 1 && <button type="button" className="ui-next-action ml-2" onClick={() => setPage(1)}>{t('回到第一页')}</button>}
          </div> : <>
            <ul className="divide-y divide-slate-200">{rows.map(row => <li key={row.code} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2">
              <span className={`rounded-md px-2 py-1 text-xs font-semibold ${STATUS_META[row.status]?.color ?? 'bg-slate-200 text-slate-700'}`}>
                {t(taskStatusLabel(row.status))}
              </span>
              <a className="ui-next-action min-w-0 [overflow-wrap:anywhere]" href={taskWorkspacePath(projectCode, row.code)}>{row.title || row.code}</a>
            </li>)}</ul>
            {pages > 1 && <CollectionPager label={t('关联任务分页')} page={page} pageCount={pages}
              pageSize={REQUIREMENT_TASK_PAGE_SIZE} total={total} onChange={setPage} />}
          </>}
    </div>}
  </div>;
}

function RequirementTable({ target, canWrite, canManage, canAddEntry, requirements, documents, suggestedFeature, search, onSearch, onCreate, ...actions }: RequirementActions & {
  target?: WorkspaceRoute['requirementTarget'];
  canWrite: boolean;
  canManage: boolean;
  canAddEntry: boolean;
  requirements: Requirement[];
  documents: RequirementDocumentSummary[];
  suggestedFeature?: Feature;
  search: string;
  onSearch: (value: string) => void;
  onCreate: () => void;
}) {
  const { projectCode, featureOptions } = actions;
  const { featureName, moduleName } = useProjectDisplayNames();
  const documentsByCode = new Map(documents.map(item => [item.code, item]));
  const featuresByCode = featureOptions.byCode;
  const needle = search.trim().toLocaleLowerCase();
  const selection = target === 'invalid' ? undefined : target;
  const filtered = target ? requirements.filter(item => item.code === selection?.code)
    : needle ? requirements.filter(item => [
        item.code, item.title, item.body, item.feature_code, featureName(item.feature_code), item.module_code, item.module_name,
        item.document_code, documentsByCode.get(item.document_code ?? '')?.title,
      ].join(' ').toLocaleLowerCase().includes(needle)) : requirements;
  const guidance = canManage
    ? t("绑定功能后即可拆成任务，再到任务详情分派给成员。")
    : canWrite ? t("你可以录入需求。请项目负责人或管理员将需求拆成任务并分派。")
      : t("当前为只读权限，可查看需求、验收标准和关联任务数量。");
  const createButton = canAddEntry && (
    <button type="button" onClick={onCreate} className="ui-button ui-button-primary"><PlusToolIcon />{t("新增需求项")}</button>
  );
  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="font-bold text-slate-900">{t("需求清单")}</h2>
          {!target && <p className="ui-help mt-1">{guidance}</p>}
          {suggestedFeature && <p className="mt-1 break-words text-xs text-cyan-800">
            {t("已预选功能「{title}」，可在表单中更改。", { title: suggestedFeature.title })}
            <a className="ui-next-action ml-2" href={requirementWorkspacePath(projectCode, { tab: 'checklist' })}>{t("取消预选")}</a>
          </p>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {target && <>
            {selection?.topic && <a className="ui-button ui-button-secondary" href={requirementWorkspacePath(projectCode, { topic: selection.topic })}>{t('返回议题')}</a>}
            {selection?.taskCode && <a className="ui-button ui-button-secondary" href={taskWorkspacePath(projectCode, selection.taskCode)}>{t('返回任务')}</a>}
            {selection?.prototypeCode && <a className="ui-button ui-button-secondary" href={designWorkspacePath(projectCode, selection.prototypeCode)}>{t('返回设计资料')}</a>}
            {selection?.threadCode && <a className="ui-button ui-button-secondary" href={agentCollabWorkspacePath({ projectCode }, { threadCode: selection.threadCode })}>{t('返回协作记录')}</a>}
            <a className="ui-next-action ml-2" href={requirementWorkspacePath(projectCode, { tab: 'checklist' })}>{t('查看全部需求项')}</a>
          </>}
          {!target && canWrite && !canManage && featuresByCode.size > 0 && (
            <a className="ui-next-action" href={taskBoardPath(projectCode, 'all', { create: 'task' })}>{t("另建临时任务")}</a>
          )}
          {!target && requirements.length > 0 && <>
            <input aria-label={t("搜索需求项")} value={search} onChange={event => onSearch(event.target.value)}
              placeholder={t("搜索编码、标题或功能")} className="form-control form-control-compact w-full sm:!w-56" />
            {createButton}
          </>}
        </div>
      </header>
      {target && !filtered.length ? (
        <p role="status" className="px-5 py-8 text-center text-sm text-slate-600">{t('当前项目中找不到这条需求。')}</p>
      ) : filtered.length ? (
        <ul className="divide-y divide-slate-100">
          {filtered.map(requirement => {
            const source = documentsByCode.get(requirement.document_code ?? '');
            const feature = featuresByCode.get(requirement.feature_code ?? '');
            const moduleLabel = requirement.module_name || moduleName(requirement.module_code);
            return (
              <li key={requirement.code} aria-current={target ? 'location' : undefined} className="grid items-center gap-4 px-5 py-4 hover:bg-slate-50/70 md:grid-cols-[minmax(0,1fr)_minmax(12rem,28%)_auto]">
                <div className="min-w-0 break-words">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="min-w-0 font-semibold text-slate-900">{requirement.title}</h3>
                    <span className="rounded-full bg-cyan-50 px-2.5 py-1 text-[11px] font-bold text-cyan-700">{t(REQUIREMENT_STATUS_LABEL[requirement.status])}</span>
                  </div>
                  <details open={target ? true : undefined} className="group">
                    <summary className="list-none cursor-pointer rounded-md outline-cyan-600">
                      <p className="mt-1 line-clamp-2 text-sm leading-5 text-slate-600 group-open:line-clamp-none">{requirement.body}</p>
                      <span className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                        <code className="break-all text-[11px]">{requirement.code}</code>
                        <span>{t("验收 {count} 项", { count: requirement.acceptance_criteria.length })}</span>
                        <span className={requirement.open_questions.length ? 'font-semibold text-amber-700' : undefined}>
                          {t("待澄清 {count} 项", { count: requirement.open_questions.length })}
                        </span>
                        <span className="ui-next-action group-open:hidden">{t("展开详情")}</span>
                        <span className="ui-next-action hidden group-open:inline-flex">{t("收起详情")}</span>
                      </span>
                    </summary>
                    <div className="mt-3 space-y-2 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
                      <h4 className="ui-field-label">{t("验收标准")}</h4>
                      {requirement.acceptance_criteria.length ? requirement.acceptance_criteria.map((item, index) => (
                        <p key={index}><code className="mr-2 text-xs text-slate-500">{item.id}</code>{item.text}</p>
                      )) : <p className="ui-help">{t("尚未填写验收标准")}</p>}
                      {requirement.open_questions.length > 0 && <>
                        <h4 className="ui-field-label">{t("待澄清问题")}</h4>
                        <ul className="list-disc pl-4">{requirement.open_questions.map((question, index) => <li key={index}>{question}</li>)}</ul>
                      </>}
                    </div>
                  </details>
                </div>
                <div className="min-w-0 space-y-1 break-words text-xs text-slate-500">
                  <p title={requirement.feature_code ?? undefined} className={feature ? 'font-semibold text-slate-800' : 'font-semibold text-amber-700'}>
                    {feature ? feature.title : requirement.feature_code ? t("原功能不可用") : t("尚未绑定功能")}
                  </p>
                  {moduleLabel && <p title={requirement.module_code ?? undefined}>{t("模块")} · {moduleLabel}</p>}
                  {source && <a href={requirementWorkspacePath(projectCode, { documentCode: source.code })} className="ui-next-action">
                    {t("来源文档")} · {source.title}
                  </a>}
                </div>
                {canManage && <div className="md:justify-self-end">
                  <RequirementAction {...actions} requirement={requirement} />
                </div>}
                {Boolean(requirement.task_count) && <RequirementTasks key={target ? 'direct' : 'list'}
                  projectCode={projectCode} code={requirement.code} count={requirement.task_count ?? 0} initiallyOpen={Boolean(target)} />}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="px-6 py-16 text-center">
          <h3 className="font-bold text-slate-800">{requirements.length ? t("没有匹配的需求项") : t("需求清单还是空的")}</h3>
          {requirements.length ? (
            <button type="button" className="ui-button ui-button-secondary mt-4" onClick={() => onSearch('')}>{t("清除搜索")}</button>
          ) : canAddEntry ? <>
            <p className="mt-2 text-sm text-slate-500">{t("先写清目标和验收标准。可以直接选择功能，也可以先关联模块或需求文档。")}</p>
            <div className="mt-5">{createButton}</div>
          </> : canWrite && <>
            <p className="mt-2 text-sm text-slate-500">{canManage ? t("先在项目中创建功能，再录入第一条需求。") : t("请联系项目负责人或管理员创建功能或模块，再录入需求。")}</p>
            {canManage && <a className="ui-button ui-button-primary mt-5" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t("前往功能模块")}</a>}
          </>}
        </div>
      )}
    </section>
  );
}

function RequirementBindingDialog({ projectCode, requirement, features, suggestedFeature, pending, error, onClose, onSubmit }: {
  projectCode: string;
  requirement: Requirement;
  features: Feature[];
  suggestedFeature?: Feature;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (feature: Feature) => void;
}) {
  const [featureCode, setFeatureCode] = useState(() =>
    features.find(feature => feature.code === suggestedFeature?.code)?.code ?? (features.length === 1 ? features[0]?.code ?? '' : ''));
  const feature = features.find(item => item.code === featureCode);
  return <WorkspaceDialog id="requirement-binding" title={t("绑定功能")} onClose={onClose} dismissDisabled={pending}
    description={t("为「{title}」选择所属功能。绑定后将打开任务表单，确认后才创建草稿。", { title: requirement.title })}>
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      if (feature && !pending) onSubmit(feature);
    }}>
      <label className="ui-field-label">{t("所属功能")}
        <select className="form-control mt-1 w-full" required value={featureCode} disabled={pending} onChange={event => setFeatureCode(event.target.value)}>
          <option value="" disabled>{t("选择所属功能")}</option>
          {features.map(item => <option key={item.code} value={item.code}>{item.title} · {item.code}</option>)}
        </select>
      </label>
      {requirement.module_code && <p className="ui-help">{t("仅显示同一模块和未归属模块的可用功能。")}</p>}
      {error && <ErrorMessage prefix={t("绑定失败")} error={error} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!pending && <a className="ui-next-action" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t("前往功能模块")}</a>}
        <button type="submit" className="ui-button ui-button-primary ml-auto" disabled={!feature || pending}>{t(pending ? "保存中…" : "绑定并继续")}</button>
      </div>
    </form>
  </WorkspaceDialog>;
}

export function requirementDocumentModule(document: RequirementDocumentSummary | undefined, modules: ProjectModule[]) {
  if (!document) return undefined;
  const project = modules.filter(item => item.project_code === document.project_code);
  if (document.module_code) return project.find(item => item.code === document.module_code);
  const exact = project.find(item => item.code === document.module_key);
  if (exact) return exact;
  const named = project.filter(item => item.name === document.module_key);
  return named.length === 1 ? named[0] : undefined;
}

function requirementDocumentDraft(document: RequirementDocumentDetail | undefined, modules: ProjectModule[]) {
  return {
    moduleCode: requirementDocumentModule(document, modules)?.code ?? '',
    title: document?.title ?? '',
    summary: document?.summary ?? '',
    keywords: document?.keywords.join('，') ?? '',
    content: document?.content ?? t(DOCUMENT_TEMPLATE),
  };
}

export function requirementImport(content: string, baseName: string, title: string, summary: string) {
  const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() || baseName;
  return {
    content, title: title.trim() ? title : heading,
    summary: summary.trim() ? summary : inferSummary(content, heading),
  };
}

export function RequirementDocumentEditor({ mode, initial, latest, modules, pending, error, onClose, onSubmit, onRefresh, onMerged }: {
  mode: 'create' | 'edit';
  initial?: RequirementDocumentDetail;
  latest?: RequirementDocumentDetail;
  modules: ProjectModule[];
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onRefresh: () => void;
  onMerged: () => void;
  onSubmit: (input: RequirementDocumentInput) => void;
}) {
  const [base, setBase] = useState(() => ({ revision: initial?.current_revision, fields: requirementDocumentDraft(initial, modules) }));
  const [draft, setDraft] = useState(base.fields);
  const { title, content, keywords, summary, moduleCode } = draft;
  const update = (patch: Partial<typeof draft>) => setDraft(current => ({ ...current, ...patch }));
  const [changeSummary, setChangeSummary] = useState('');
  const [reading, setReading] = useState(false);
  const dirty = Boolean(changeSummary) || !sameDraftValue(base.fields, draft);
  const current = initial && latest && initial.project_code === latest.project_code && initial.code === latest.code &&
    latest.can_edit && latest.state === 'active' ? latest : undefined;
  const comparison = current && base.revision && current.current_revision > base.revision ? current : undefined;
  const conflict = error instanceof ApiError && error.code === 'requirement_document_revision_conflict';
  const stale = mode === 'edit' && (!current || base.revision !== current.current_revision || conflict);
  const selectedModule = modules.find(item => item.code === moduleCode &&
    (item.status !== 'archived' || item.code === base.fields.moduleCode));
  const disabled = stale || !selectedModule || !title.trim() || !content.trim() || (mode === 'edit' && !changeSummary.trim());

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!selectedModule || disabled || pending || reading) return;
    onSubmit({
      module_code: selectedModule.code, module_key: selectedModule.name,
      title, summary: summary.trim() || inferSummary(content, title), content,
      keywords: keywords.split(/[,，\n]/).map(item => item.trim()).filter(Boolean),
      ...(mode === 'edit' ? { change_summary: changeSummary, base_revision: base.revision } : {}),
    });
  }

  return (
    <WorkspaceFormDialog title={mode === 'create' ? t('上传或新建需求文档') : t('编辑 {0}', { 0: base.fields.title })}
      description={mode === 'create' ? t('支持 Markdown 和 TXT 文件。保存后团队成员即可阅读和分享。')
        : t('保存后将生成第 {0} 版，历史版本仍可查阅。', { 0: (current?.current_revision ?? base.revision ?? 0) + 1 })}
      dirty={dirty} pending={pending} onClose={onClose} onSubmit={submit}
      submitLabel={mode === 'create' ? t('保存需求文档') : t('保存新版本')} submitDisabled={disabled || reading}>
      <fieldset className="min-w-0 space-y-5" disabled={reading}>
        {comparison && <DraftChanges key={comparison.current_revision} revision={comparison.current_revision}
          base={base.fields} draft={draft} latest={requirementDocumentDraft(comparison, modules)}
          labels={{ title: '文档标题', summary: '摘要', content: 'Markdown 正文', moduleCode: '所属模块', keywords: '检索关键词' }}
          format={(key, value) => key === 'moduleCode' ? modules.find(item => item.code === value)?.name ?? value : value}
          onMerge={fields => {
            setBase({ revision: comparison.current_revision, fields: requirementDocumentDraft(comparison, modules) });
            setDraft(fields);
            onMerged();
          }} />}
        {stale && !comparison && <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
          {t('其他成员已保存新版本，当前草稿已保留。请重新同步后核对修改。')}
          <button type="button" onClick={onRefresh} className="ui-next-action ml-2">{t('重新同步')}</button>
        </div>}
        <div className="grid gap-4 sm:grid-cols-[240px_1fr]">
          <div className="block text-sm font-semibold text-slate-700">
            {t("所属模块")}<div className="mt-1.5">
              <FormSelect
                required
                value={moduleCode}
                onChange={moduleCode => update({ moduleCode })}
                ariaLabel={t("所属模块")}
                placeholder={t("请选择功能模块")}
                options={modules.map((module) => ({
                  value: module.code,
                  label: module.name,
                  meta: module.status === 'archived' ? t("已归档") : undefined,
                  disabled: module.status === 'archived' && module.code !== base.fields.moduleCode,
                }))}
              />
            </div>
          </div>
          <Field label={t("文档标题")}><input autoFocus required value={title} onChange={(event) => update({ title: event.target.value })} placeholder={t("例如：账号、身份与权限需求说明")} className="form-control" /></Field>
        </div>
        <Field label={t("摘要")} hint={t("可留空，系统会从正文首段自动生成。")}><textarea rows={3} value={summary} onChange={(event) => update({ summary: event.target.value })} className="form-control resize-y leading-6" /></Field>
        <Field label={t("检索关键词")} hint={t("逗号分隔，帮助人和 Agent 快速找到文档。")}><input value={keywords} onChange={(event) => update({ keywords: event.target.value })} placeholder={t("登录，账号，密码，权限")} className="form-control" /></Field>
        <MarkdownEditorField value={content} onReading={setReading} onChange={value => update({ content: value })}
          onImport={(value, name) => update(requirementImport(value, name, title, summary))} />
        {mode === 'edit' && <Field label={t("本次修改说明")} hint={t("一句话说明改了什么，便于协作者判断是否需要重读。")}><input required value={changeSummary} onChange={(event) => setChangeSummary(event.target.value)} placeholder={t("例如：补充首次登录和密码重置规则")} className="form-control" /></Field>}
        {error && !conflict && <ErrorMessage prefix={t("保存失败")} error={error} />}
      </fieldset>
    </WorkspaceFormDialog>
  );
}

function RequirementEntryDialog({ initialDocument, initialFeature, documents, modules, features, canManage, pending, error, onClose, onSubmit }: {
  initialDocument?: RequirementDocumentDetail;
  initialFeature?: Feature;
  documents: RequirementDocumentSummary[];
  modules: ProjectModule[];
  features: Feature[];
  canManage: boolean;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: CreateRequirementInput) => void;
}) {
  const [documentCode, setDocumentCode] = useState(initialDocument?.code ?? '');
  const [moduleCode, setModuleCode] = useState(initialFeature?.module_code ?? '');
  const [featureCode, setFeatureCode] = useState(initialFeature?.code ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [criteria, setCriteria] = useState<RequirementAcceptanceCriterion[]>([{ id: 'AC-1', text: '' }]);
  const [questions, setQuestions] = useState<string[]>(['']);

  const source = documents.find(item => item.code === documentCode);
  const sourceModule = requirementDocumentModule(source, modules);
  const selectedModule = sourceModule ?? modules.find(item => item.code === moduleCode);
  const filteredFeatures = features.filter(item => matchesModule(item, selectedModule?.code));
  const selectedFeature = filteredFeatures.find(item => item.code === featureCode);
  const hasScope = Boolean(source || selectedModule || selectedFeature);
  const featureOnly = !documents.length && !modules.length && filteredFeatures.length > 0;
  const acceptance = prepareCriteria(criteria, 'requirement');
  const dirty = Boolean(title || body || questions.some(Boolean) || criteria.length !== 1 || criteria[0]?.text
    || criteria[0]?.id !== 'AC-1' || documentCode !== (initialDocument?.code ?? '')
    || featureCode !== (initialFeature?.code ?? '') || moduleCode !== (initialFeature?.module_code ?? ''));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!hasScope || !acceptance.valid || pending || !title.trim() || !body.trim()) return;
    onSubmit({
      document_code: source?.code,
      feature_code: selectedFeature?.code ?? null,
      module_code: selectedModule?.code ?? null,
      module_name: selectedModule?.name ?? null,
      title: title.trim(),
      body: body.trim(),
      acceptance_criteria: acceptance.rows,
      open_questions: questions.map(item => item.trim()).filter(Boolean),
      status: 'draft',
    });
  }

  return (
    <WorkspaceFormDialog title={t("新增需求项")} dirty={dirty}
      description={!canManage ? t("你可以录入需求。请项目负责人或管理员将需求拆成任务并分派。")
        : featureOnly ? t("选择所属功能后，可将需求拆成任务。") : t("选择功能后可继续拆成任务。暂时没有功能时，可以先关联模块或需求文档。")}
      pending={pending} onClose={onClose} onSubmit={submit} submitLabel={t("加入需求清单")} submitDisabled={!hasScope || !acceptance.valid || !title.trim() || !body.trim()}>
      <div className="space-y-5">
        <div>
          <div className="grid gap-4 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
            {documents.length > 0 && <Field label={t("来源文档")}>
              <select value={source?.code ?? ''} onChange={event => {
                setDocumentCode(event.target.value);
                setModuleCode('');
                setFeatureCode('');
              }} className="form-control bg-white">
                <option value="">{t("暂不关联")}</option>
                {documents.map(item => <option key={item.code} value={item.code}>{item.module_key} · {item.title}</option>)}
              </select>
            </Field>}
            {modules.length > 0 && <Field label={t("所属模块")}>
              <select value={selectedModule?.code ?? ''} disabled={Boolean(sourceModule)} onChange={event => {
                setModuleCode(event.target.value);
                setFeatureCode('');
              }} className="form-control bg-white">
                <option value="">{t("暂不归属")}</option>
                {modules.map(item => <option key={item.code} value={item.code}>{item.name} · {item.code}</option>)}
              </select>
            </Field>}
            {filteredFeatures.length > 0 && <Field label={t("所属功能")}>
              <select value={selectedFeature?.code ?? ''} onChange={event => setFeatureCode(event.target.value)} className="form-control bg-white">
                <option value="">{t("暂不绑定")}</option>
                {filteredFeatures.map(item => <option key={item.code} value={item.code}>{item.title} · {item.code}</option>)}
              </select>
            </Field>}
          </div>
          {!hasScope && <p role="status" className="ui-help mt-2">{t(featureOnly ? "请选择所属功能以继续。" : "来源文档、所属模块和所属功能至少选择一项。")}</p>}
        </div>
        <Field label={t("需求项标题")}><input autoFocus required value={title} onChange={(event) => setTitle(event.target.value)} className="form-control" /></Field>
        <Field label={t("需求说明")}><textarea required rows={6} value={body} onChange={(event) => setBody(event.target.value)} className="form-control resize-y leading-6" /></Field>
        <AcceptanceFields mode="requirement" criteria={criteria} onChange={setCriteria} />
        <EditableList title={t("待澄清问题")} onAdd={() => setQuestions((items) => [...items, ''])}>{questions.map((question, index) => <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2"><input aria-label={t("待澄清问题 {0}", { "0": index + 1 })} value={question} onChange={(event) => setQuestions((items) => items.map((item, itemIndex) => itemIndex === index ? event.target.value : item))} className="form-control" /><RemoveButton onClick={() => setQuestions((items) => items.filter((_, itemIndex) => itemIndex !== index))} /></div>)}</EditableList>
        {error && <ErrorMessage prefix={t("创建失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function RequirementTaskDialog({ projectCode, requirement, requirements, pending, error, onClose, onSubmit }: {
  projectCode: string;
  requirement: Requirement;
  requirements: Requirement[];
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: CreateTaskInput) => void;
}) {
  const [title, setTitle] = useState(requirement.title);
  const [profile, setProfile] = useState<'planner' | 'builder' | 'verifier'>('builder');
  const [selectedCodes, setSelectedCodes] = useState<string[]>([requirement.code]);
  const [initialCriteria] = useState(() => requirement.acceptance_criteria.length
    ? requirement.acceptance_criteria : [{ id: 'AC-1', text: '' }]);
  const [criteria, setCriteria] = useState(initialCriteria);
  const dirty = title !== requirement.title || profile !== 'builder' || selectedCodes.length !== 1
    || criteria.length !== initialCriteria.length || criteria.some((item, index) =>
      item.id !== initialCriteria[index]?.id || item.text !== initialCriteria[index]?.text);
  const [prepare] = useState(createTaskAttempt);
  const [handoff, setHandoff] = useState<TaskDraftRequest | null>(null);
  const input = requirementTaskInput(requirement, { title, profile, acceptance: criteria, requirement_codes: selectedCodes });
  if (handoff) return <TaskDraftHandoff projectCode={projectCode} draft={handoff} dirty={dirty}
    onBack={() => setHandoff(null)} onClose={onClose} />;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (input && !pending) onSubmit(prepare(input));
  }

  return (
    <WorkspaceFormDialog title={t("从需求项拆解任务")} dirty={dirty}
      description={t("保存后将直接打开草稿。请在任务详情中分派执行人，创建草稿不会自动启动 Agent。")}
      pending={pending} onClose={onClose} onSubmit={submit}
      secondary={<button type="button" className="ui-button ui-button-secondary" disabled={pending || !input}
        onClick={() => { if (input) setHandoff(prepare(input)); }}>{t('交给 Agent')}</button>}
      submitLabel={t("创建草稿并打开")} submitDisabled={!input}>
      <div className="space-y-5">
        <p className="ui-help [overflow-wrap:anywhere]">{t('来源需求')} · <code>{requirement.code}</code></p>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_14rem]">
          <Field label={t("任务标题")}><input autoFocus required value={title} onChange={event => setTitle(event.target.value)} className="form-control" /></Field>
          <Field label={t("执行角色")}>
            <select value={profile} onChange={event => setProfile(event.target.value as typeof profile)} className="form-control bg-white">
              {(['builder', 'planner', 'verifier'] as const).map(role => <option key={role} value={role}>{t(PROFILE_META[role])}</option>)}
            </select>
          </Field>
        </div>
        <AcceptanceFields mode="split" criteria={criteria} onChange={setCriteria} />
        {requirements.length > 1 && (
          <fieldset className="rounded-xl border border-slate-200 p-3.5">
            <legend className="px-1 text-xs font-semibold text-slate-700">{t("关联需求（可多选）")}</legend>
            <div className="mt-2 max-h-36 space-y-1.5 overflow-y-auto">
              {requirements.map((item) => {
                const checked = selectedCodes.includes(item.code);
                return (
                  <label key={item.code} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1 text-xs text-slate-700 hover:bg-slate-50">
                    <input
                      type="checkbox"
                      className="mt-0.5 accent-cyan-700"
                      checked={checked}
                      disabled={item.code === requirement.code || (!checked && selectedCodes.length >= 50)}
                      onChange={(event) => {
                        setSelectedCodes((codes) => (
                          event.target.checked
                            ? [...codes, item.code]
                            : codes.filter((code) => code !== item.code)
                        ));
                      }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="font-medium text-slate-800">{item.title}</span>
                      <code className="ml-1.5 text-[10px] text-slate-400">{item.code}</code>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        )}
        {error && <ErrorMessage prefix={t("任务创建失败")} error={error} />}
      </div>
    </WorkspaceFormDialog>
  );
}

function inferSummary(content: string, fallback: string): string {
  return content.split(/\n\s*\n/).map((part) => part.replace(/^#{1,6}\s+.+$/gm, '').replace(/^[-*]\s+/gm, '').trim()).find(Boolean)?.slice(0, 240) || fallback;
}

function PlusToolIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M10 4v12M4 10h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function UploadToolIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M10 13V3m0 0L6.5 6.5M10 3l3.5 3.5M4 12.5V16h12v-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function ShareToolIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="M7.5 11.5 12.5 6m-7 2H4a3 3 0 0 0 0 6h3m6-8h3a3 3 0 1 1 0 6h-1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
}

function EditToolIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="m4 13.5-.5 3 3-.5L15 7.5 12.5 5 4 13.5ZM11.5 6l2.5 2.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function ExtractToolIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-3.5 w-3.5 shrink-0"><path d="m10 2 .8 3.2L14 6l-3.2.8L10 10l-.8-3.2L6 6l3.2-.8L10 2Zm5 8 .55 2.45L18 13l-2.45.55L15 16l-.55-2.45L12 13l2.45-.55L15 10ZM5 11l.65 2.35L8 14l-2.35.65L5 17l-.65-2.35L2 14l2.35-.65L5 11Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>;
}

function EmptyLibrary({ onCreate, canWrite }: { canWrite: boolean; onCreate: () => void }) {
  return <div className="grid min-h-[720px] place-items-center p-8 text-center"><div><div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-cyan-50 text-xl text-cyan-700">{t("需")}</div><h2 className="mt-4 text-xl font-bold text-slate-900">{t("上传第一份需求文档")}</h2><p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-slate-500">{t("支持 Markdown 和纯文本。保存后团队成员即可阅读、分享，并继续提炼需求项。")}</p>{canWrite && <button type="button" onClick={onCreate} className="ui-button ui-button-primary mt-5">{t("上传 / 新建文档")}</button>}</div></div>;
}

function EditableList({ title, onAdd, children }: { title: string; onAdd: () => void; children: ReactNode }) {
  return <section><div className="flex items-center justify-between"><h3 className="text-sm font-bold text-slate-800">{title}</h3><button type="button" onClick={onAdd} className="ui-button ui-button-secondary ui-button-compact">{t("添加一条")}</button></div><div className="mt-3 space-y-2">{children}</div></section>;
}

function RemoveButton({ onClick }: { onClick: () => void }) {
  return <button type="button" onClick={onClick} className="ui-button ui-button-danger">{t("移除")}</button>;
}
