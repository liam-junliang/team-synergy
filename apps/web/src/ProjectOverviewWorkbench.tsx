import { useLocale } from './useLocale';
import { userFacingError } from './apiError';
import { t, formatDate } from './i18n.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import {
  bindProjectHomeDocument, getProjectHome, listHandoffLibrary, listProjectMembers, listProjectRepositories,
  type HandoffDocumentSummary,
  type ProjectHome, type ProjectHomeDocument, type ProjectHomeSlot,
} from './api';
import { MarkdownDocument } from './MarkdownDocument';
import { roleMeta } from './projectManagement';
import { projectReadErrors, ProjectSyncBoundary } from './taskRefresh';
import { useProjectAccess } from './useProjectAccess';
import { HandoffDocumentEditor } from './HandoffDocumentEditor';
export { homeDocumentRevision } from './HandoffDocumentEditor';
import { ProjectDeliveryPanel } from './ProjectDeliveryPanel';
import { IndependentReviewHint, ProjectMemberManagement } from './ProjectMemberManagement';
import { WorkspaceDialog } from './WorkspaceDialog';
import { projectDocumentWorkspacePath, projectFolderWorkspacePath, projectRepositoriesWorkspacePath, projectWorkspacePath, requirementWorkspacePath } from './workspaceRouting';

const HOME_SECTIONS: Array<{ slot: ProjectHomeSlot; title: string; description: string; placeholder: string }> = [
  { slot: 'overview', get title() { return t("项目说明"); }, get description() { return t("项目的目标、范围与当前重点。"); }, get placeholder() { return t("## 项目目标\n\n说明要解决的问题和期望结果。\n\n## 项目范围\n\n说明本阶段包含的工作与边界。"); } },
  { slot: 'guide', get title() { return t("参与指引"); }, get description() { return t("从准备环境到领取任务、提交与验收。"); }, get placeholder() { return t("## 准备环境\n\n说明仓库、依赖和启动方式。\n\n## 领取任务\n\n说明领取任务前需要阅读的资料与协作流程。\n\n## 提交与验收\n\n说明提交产物、测试证据和验收方式。"); } },
];

type HomeDialog = { slot: ProjectHomeSlot; mode: 'bind' | 'create' | 'edit'; document: ProjectHomeDocument | null };

export function activeHomeDocuments(documents: HandoffDocumentSummary[]): HandoffDocumentSummary[] {
  return documents.filter((document) => document.status === 'active' && (!document.source_kind || document.source_kind === 'project'));
}

export function ProjectOverviewWorkbench({ projectCode, viewerCode }: { projectCode: string; viewerCode?: string }) {
  useLocale();
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<HomeDialog | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const homeQuery = useQuery({ queryKey: ['project-home', projectCode], queryFn: () => getProjectHome(projectCode) });
  const { project: projectQuery, canManage: manage, keepManageDraft } = useProjectAccess(projectCode);
  const membersQuery = useQuery({
    queryKey: ['project-members', projectCode],
    queryFn: () => listProjectMembers(projectCode, projectQuery.data?.member_management_supported === false),
    enabled: Boolean(projectQuery.data),
  });
  const repositoriesQuery = useQuery({ queryKey: ['project-repositories', projectCode], queryFn: () => listProjectRepositories(projectCode) });
  const project = projectQuery.data;
  const canManage = project?.code === projectCode && manage;
  const { failed, retry } = projectReadErrors([homeQuery]);
  const source = homeQuery.data?.project_code === projectCode && !failed ? homeQuery.data : undefined;
  const home = source && { ...source, can_edit: source.can_edit && canManage && !retry };
  const keepDialog = source?.can_edit && keepManageDraft && project?.code === projectCode;
  useEffect(() => {
    if (!keepDialog) setDialog(null);
  }, [keepDialog]);
  const repositories = (repositoriesQuery.data ?? []).filter((repository) => repository.status === 'active');
  const members = membersQuery.data ?? [];

  function saved(updatedHome?: ProjectHome) {
    if (updatedHome) queryClient.setQueryData(['project-home', projectCode], updatedHome);
    setDialog(null);
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ['project-home', projectCode] }),
      queryClient.invalidateQueries({ queryKey: ['handoff-library', projectCode] }),
      queryClient.invalidateQueries({ queryKey: ['handoff-document'] }),
    ]);
  }

  return (
    <ProjectSyncBoundary retry={retry}>
    <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50 px-4 pb-24 pt-4 sm:px-6 sm:pt-6">
      <div className="mx-auto max-w-[1360px]">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 max-w-3xl"><h1 className="ui-page-title">{project?.name || t("项目首页")}</h1><p className="ui-page-description whitespace-pre-wrap">{project?.description || t("了解项目目标、参与方式与团队规范。")}</p>{projectQuery.error && <InlineError error={projectQuery.error} />}</div>
          <nav aria-label={t('项目快捷入口')} className="grid w-full grid-cols-2 gap-2 min-[400px]:flex min-[400px]:w-auto min-[400px]:flex-wrap">
            <a href={requirementWorkspacePath(projectCode)} className="ui-button ui-button-secondary">{t('需求')}</a>
            <a href={projectWorkspacePath(projectCode, 'plan')} className="ui-button ui-button-secondary">{t('计划')}</a>
            <a href={projectWorkspacePath(projectCode, 'board')} className="ui-button ui-button-primary">{t('任务看板')}</a>
            <a href={projectWorkspacePath(projectCode, 'documents')} className="ui-button ui-button-secondary">{t('全部文档')}</a>
          </nav>
        </header>
        {viewerCode && projectQuery.isSuccess && project?.code === projectCode && <ProjectDeliveryPanel project={project} viewerCode={viewerCode} />}
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(22rem,34%)]">
          <div className="ui-surface divide-y divide-slate-100">
            {homeQuery.isLoading ? <p className="ui-help p-5">{t('正在加载项目首页…')}</p> : failed && homeQuery.error ? (
              <div className="p-5"><InlineError error={homeQuery.error} /><button type="button" onClick={() => void homeQuery.refetch()} className="ui-button ui-button-secondary mt-3">{t('重试加载')}</button></div>
            ) : home && <>
              {HOME_SECTIONS.map((section) => {
                const document = home[section.slot];
                const missing = t('尚未设置{title}', { title: section.title });
                return <section key={section.slot} aria-labelledby={`home-${section.slot}`} className="min-w-0 p-4 sm:p-5">
                  <header className="flex flex-wrap items-start justify-between gap-3">
                    <div className={document ? 'min-w-0 basis-full sm:flex-1' : 'min-w-0 flex-1'}>
                      <h2 id={`home-${section.slot}`} className="ui-section-title" title={document ? undefined : missing}>{section.title}</h2>
                      <p className="ui-help mt-1">{section.description}</p>
                    </div>
                    {document ? <div className="flex flex-wrap gap-2">
                      <a href={projectDocumentWorkspacePath(projectCode, document.document_code)} className="ui-button ui-button-secondary ui-button-compact">{t('打开文档')}</a>
                      {home.can_edit && <>
                        <button type="button" onClick={() => setDialog({ slot: section.slot, mode: 'bind', document })} className="ui-button ui-button-secondary ui-button-compact">{t('更换文档')}</button>
                        <button type="button" onClick={() => setDialog({ slot: section.slot, mode: 'edit', document })} className="ui-button ui-button-secondary ui-button-compact">{t('编辑正文')}</button>
                      </>}
                    </div> : home.can_edit && <details name="home-setup" className="max-w-full open:basis-full sm:open:basis-auto">
                      <summary aria-label={t('设置{title}', { title: section.title })} className="cursor-pointer text-right text-sm font-semibold text-cyan-700">{t('设置')}</summary>
                      <div className="mt-2 flex flex-wrap justify-end gap-2">
                        <button type="button" onClick={() => setDialog({ slot: section.slot, mode: 'bind', document })} className="ui-button ui-button-secondary ui-button-compact">{t('绑定已有文档')}</button>
                        <button type="button" onClick={() => setDialog({ slot: section.slot, mode: 'create', document })} className="ui-button ui-button-secondary ui-button-compact">{t('新建文档')}</button>
                      </div>
                    </details>}
                  </header>
                  {document && <div className="mt-4">
                    <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-100 pb-3">
                      <h3 className="min-w-0 break-words text-sm font-semibold text-slate-700">{document.title}</h3>
                      <span className="ui-meta">r{document.revision}{document.updated_at ? ` · ${formatDate(document.updated_at)}` : ''}</span>
                    </div>
                    <div className="min-w-0 break-words">{document.content.trim() ? <MarkdownDocument content={document.content} /> : <p className="ui-help">{t('这份文档尚无正文。')}</p>}</div>
                  </div>}
                </section>;
              })}
              <ProjectStandardsSection projectCode={projectCode} home={home} />
              {!home.can_edit && (!home.overview || !home.guide || !home.standards.length) && <p className="ui-help px-5 py-3">{t('项目负责人或管理员设置后，成员可在这里查看。')}</p>}
            </>}
          </div>
          <aside aria-label={t("项目成员与仓库")} className="grid min-w-0 gap-5 sm:grid-cols-2 lg:grid-cols-1">
            <section className="ui-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="ui-section-title">{t('项目成员列表')}<span className="ml-2 font-normal text-slate-500">{membersQuery.isSuccess ? members.length : ''}</span></h2>
                {project && <button type="button" onClick={() => setMembersOpen(true)} className="ui-button ui-button-secondary ui-button-compact">{t('成员与权限')}</button>}
              </div>
              {projectQuery.isSuccess && project && membersQuery.isSuccess && <IndependentReviewHint project={project} members={members} />}
              {projectQuery.error ? <InlineError error={projectQuery.error} /> : !project || membersQuery.isLoading ? <p className="ui-help mt-4">{t("正在加载成员…")}</p> : membersQuery.error ? <InlineError error={membersQuery.error} /> : <ul className="mt-4 space-y-3">
                {members.map((member) => <li key={member.code} className="flex min-w-0 items-center gap-3">
                  <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600">{member.display_name.slice(0, 1)}</span>
                  <span className="min-w-0 flex-1"><span className="block break-words text-sm text-slate-700">{member.display_name}</span>{member.account && <span className="ui-meta mt-0.5 block break-all">@{member.account}</span>}{member.is_external && <span className="mt-1 block text-xs text-cyan-700">{t('外部协作')}</span>}{member.access_source === 'team' && <span className="ui-meta mt-1 block">{t('团队规则')}</span>}</span>
                  <span className={`shrink-0 text-xs ${(member.effective_role ?? member.role) === 'owner' ? 'font-semibold text-cyan-700' : 'text-slate-500'}`}>{roleMeta(member.effective_role ?? member.role).label}</span>
                </li>)}
                {members.length === 0 && <li className="ui-help">{t("暂无项目成员信息。")}</li>}
              </ul>}
            </section>
            <section className="ui-surface p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="ui-section-title">{t('项目代码仓库')}<span className="ml-2 font-normal text-slate-500">{repositoriesQuery.isSuccess ? repositories.length : ''}</span></h2>
                {canManage && <a href={projectRepositoriesWorkspacePath(projectCode)} className="ui-button ui-button-secondary ui-button-compact">
                  {repositoriesQuery.isSuccess && !repositories.length ? t('关联仓库') : t('管理仓库')}
                </a>}
              </div>
              {repositoriesQuery.isLoading ? <p className="ui-help mt-4">{t("正在加载仓库…")}</p> : repositoriesQuery.error ? <InlineError error={repositoriesQuery.error} /> : <ul className="mt-4 space-y-4">
                {repositories.map((repository) => <li key={repository.code} className="min-w-0 border-b border-slate-100 pb-4 last:border-0 last:pb-0"><h3 className="break-words text-sm font-semibold text-slate-700">{repository.name}</h3>{repository.purpose && <p className="ui-help mt-1 break-words">{repository.purpose}</p>}<p className="mt-2 break-all font-mono text-[11px] leading-5 text-slate-500">{repository.remote_url}</p></li>)}
                {repositories.length === 0 && <li className="ui-help">{canManage ? t('按需关联 Git 仓库，方便 Agent 检出项目代码。') : t('尚未关联代码仓库。')}</li>}
              </ul>}
            </section>
          </aside>
        </div>
      </div>
      {dialog && keepDialog && source && <HomeSectionDialog key={`${projectCode}-${dialog.slot}-${dialog.mode}-${dialog.document?.document_code ?? 'new'}`} projectCode={projectCode} overviewFolderCode={source.overview_folder_code} dialog={dialog} onClose={() => setDialog(null)} onSaved={saved} />}
      {membersOpen && project && <ProjectMemberManagement project={project} onClose={() => setMembersOpen(false)} />}
    </main>
    </ProjectSyncBoundary>
  );
}

function ProjectStandardsSection({ projectCode, home }: { projectCode: string; home: ProjectHome }) {
  useLocale();
  const folderHref = projectFolderWorkspacePath(projectCode, home.standards_folder_code);
  const hasStandards = home.standards.length > 0;
  return <section aria-labelledby="home-standards" className="min-w-0 p-4 sm:p-5">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 basis-full sm:flex-1">
        <h2 id="home-standards" className="ui-section-title" title={hasStandards ? undefined : t('暂无项目规范')}>{t('项目规范')}{hasStandards && <span className="ml-2 text-xs font-normal text-slate-500">{t('{count} 份规范', { count: home.standards.length })}</span>}</h2>
        {hasStandards ? <p className="ui-help mt-1">{t('规范记录协作与实现约定。')} <a href={requirementWorkspacePath(projectCode)} className="ui-next-action">{t('前往需求维护功能目标、业务规则和验收标准。')}</a></p>
          : <p className="ui-help mt-1">{home.can_edit ? t('新增规范，或在文档库中将已有文档移入“项目规范”目录。') : t('暂无项目规范')}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <a href={folderHref} aria-label={t('打开项目规范目录')} className="ui-next-action">{t('打开目录')}</a>
        {home.can_edit && <a href={projectFolderWorkspacePath(projectCode, home.standards_folder_code, true)} className="ui-button ui-button-secondary ui-button-compact">{t('新增规范')}</a>}
      </div>
    </header>
      {hasStandards && <ul className="mt-3 divide-y divide-slate-100">{home.standards.map((document) => <li key={document.document_code} className="flex items-start justify-between gap-3 py-3">
        <div className="min-w-0"><h3 className="break-words text-sm font-semibold text-slate-800"><a href={projectDocumentWorkspacePath(projectCode, document.document_code)} className="hover:text-cyan-700">{document.title}</a></h3><p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-slate-500">{document.summary.trim() || t("暂无摘要，打开文档查看规范。")}</p><p className="ui-meta mt-1">r{document.revision}{document.updated_at ? ` · ${formatDate(document.updated_at)}` : ''}</p></div>
        <a href={projectDocumentWorkspacePath(projectCode, document.document_code)} aria-label={t("打开规范：{p0}", { p0: document.title })} className="ui-button ui-button-secondary ui-button-compact shrink-0">{t("打开")}</a>
      </li>)}</ul>}
      {home.can_edit && hasStandards && <p className="ui-help mt-2">{t('可在文档库中编辑已有文档，将所属文件夹改为“项目规范”。')}</p>}
  </section>;
}

function HomeSectionDialog({ projectCode, overviewFolderCode, dialog, onClose, onSaved }: { projectCode: string; overviewFolderCode?: string; dialog: HomeDialog; onClose: () => void; onSaved: (home?: ProjectHome) => void }) {
  useLocale();
  const section = HOME_SECTIONS.find((item) => item.slot === dialog.slot) ?? HOME_SECTIONS[0];
  const [pending, setPending] = useState(false);
  const [mode, setMode] = useState(dialog.mode);
  if (mode !== 'bind') {
    return <HandoffDocumentEditor projectCode={projectCode} home={section} folderCode={overviewFolderCode}
      documentCode={mode === 'edit' ? dialog.document?.document_code : undefined}
      onClose={onClose} onSaved={(_, updatedHome) => onSaved(updatedHome)} />;
  }
  return <WorkspaceDialog id="home-dialog" title={section.title + ' · ' + t('绑定文档')}
    description={t('首页直接引用文档库中的文档，正文更新会同步展示。')} onClose={onClose} dismissDisabled={pending}>
    <HomeBindingForm projectCode={projectCode} slot={dialog.slot} current={dialog.document} overviewFolderCode={overviewFolderCode}
      onCreate={() => setMode('create')} onSaved={onSaved} onPending={setPending} />
  </WorkspaceDialog>;
}

function HomeBindingForm({ projectCode, slot, current, overviewFolderCode, onCreate, onSaved, onPending }: {
  projectCode: string; slot: ProjectHomeSlot; current: ProjectHomeDocument | null; overviewFolderCode?: string;
  onCreate: () => void; onSaved: (home?: ProjectHome) => void; onPending: (pending: boolean) => void;
}) {
  useLocale();
  const [documentCode, setDocumentCode] = useState(current?.document_code ?? '');
  const libraryQuery = useQuery({ queryKey: ['handoff-library', projectCode, ''], queryFn: () => listHandoffLibrary(projectCode) });
  const documents = activeHomeDocuments(libraryQuery.data?.documents ?? []).filter((document) => (
    !overviewFolderCode || document.folder_code === overviewFolderCode
  ));
  const mutation = useMutation({
    mutationFn: () => bindProjectHomeDocument(projectCode, slot, documentCode || null),
    onMutate: () => onPending(true),
    onSuccess: onSaved,
    onSettled: () => onPending(false),
  });
  if (libraryQuery.isSuccess && !current && !documents.length) return <div className="flex flex-wrap items-center justify-between gap-3">
    <p className="ui-help">{t('当前目录没有可绑定的项目文档。')}</p>
    <button type="button" onClick={onCreate} className="ui-button ui-button-primary">{t('新建文档')}</button>
  </div>;
  const validSelection = documentCode !== (current?.document_code ?? '') && (!documentCode || documents.some((document) => document.document_code === documentCode));
  const canSave = validSelection && libraryQuery.isSuccess && !mutation.isPending;
  return <form onSubmit={(event) => { event.preventDefault(); if (canSave) mutation.mutate(); }} className="space-y-4">
    <label className="ui-field-label">{t('选择现有文档')}
      <select value={documentCode} onChange={(event) => setDocumentCode(event.target.value)} disabled={!libraryQuery.isSuccess || mutation.isPending} className="form-control mt-2 w-full bg-white">
        <option value="">{t('暂不绑定')}</option>
        {current && !documents.some(document => document.document_code === current.document_code) &&
          <option value={current.document_code} disabled>{current.title} · r{current.revision}</option>}
        {documents.map((document) => <option key={document.document_code} value={document.document_code}>{document.title} · r{document.current_revision}</option>)}
      </select>
    </label>
    {libraryQuery.isLoading && <p className="ui-help">{t('正在加载项目文档…')}</p>}
    {libraryQuery.error && <InlineError error={libraryQuery.error} />}
    <p className="ui-help">{t('仅展示当前项目未归档的文档。更换或解除绑定会保留原文档。')}</p>
    {mutation.error && <InlineError error={mutation.error} write />}
    <div className="flex justify-end"><button disabled={!canSave} className="ui-button ui-button-primary">{mutation.isPending ? t('保存中…') : t('保存绑定')}</button></div>
  </form>;
}

function InlineError({ error, write }: { error: Error; write?: boolean }) {
  useLocale();
  return <p role="alert" className="mt-3 break-words rounded-lg bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700">{userFacingError(error, write ? 'write' : 'read')}</p>;
}
