import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { createProjectRepository, listProjectRepositories, updateProjectRepository,
  type ProjectRepository, type ProjectSummary, type SaveProjectRepositoryInput } from './api';
import { LocalProjectBinding, safeCode } from './AgentStarter';
import { canProject } from './projectManagement';
import { CopyCommand } from './SkillShared';
import { WorkspaceDialog } from './WorkspaceDialog';
import { TaskSyncBoundary, transientTaskError } from './taskRefresh';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { agentFleetWorkspacePath, projectRepositoriesWorkspacePath } from './workspaceRouting';
import { ApiError, userFacingError } from './apiError';
import { DraftChanges } from './DraftChanges';
import { sameDraftValue } from './draftFields';
import { useDraftGuard } from './useDraftGuard';

const empty = { name: '', purpose: '', remote_url: '', default_branch: 'main' };

const fieldLabels = { name: '仓库名称', purpose: '用途说明', remote_url: 'Git 地址', default_branch: '默认分支' };

function repositoryFields(repository?: ProjectRepository) {
  return repository ? { name: repository.name, purpose: repository.purpose ?? '', remote_url: repository.remote_url,
    default_branch: repository.default_branch ?? '' } : empty;
}

function repositoryChanges(base: ProjectRepository, draft: SaveProjectRepositoryInput) {
  return {
    ...(draft.name !== base.name && { name: draft.name }),
    ...(draft.purpose !== base.purpose && { purpose: draft.purpose }),
    ...(draft.default_branch !== base.default_branch && { default_branch: draft.default_branch }),
    ...(draft.remote_url !== base.remote_url && { remote_url: draft.remote_url }),
    expected_updated_at: base.updated_at,
  };
}

function conflict(error: unknown) {
  return error instanceof ApiError && error.code === 'repository_revision_conflict';
}

export function ProjectRepositoriesDialog({ project, retry, onClose, onCreated }: {
  project: ProjectSummary; retry?: () => void; onClose: () => void;
  onCreated?: (repository: ProjectRepository) => void;
}) {
  useLocale();
  const client = useQueryClient();
  const queryKey = ['project-repositories', project.code];
  const repositories = useQuery({ queryKey, queryFn: () => listProjectRepositories(project.code) });
  const [editing, setEditing] = useState<ProjectRepository>();
  const [confirming, setConfirming] = useState<ProjectRepository>();
  const [form, setForm] = useState(empty);
  const cached = Boolean(repositories.data && transientTaskError(repositories.error));
  const rows = repositories.isSuccess || cached
    ? repositories.data?.filter(item => !item.project_code || item.project_code === project.code) : undefined;
  const retryRead = retry || cached ? () => {
    retry?.();
    if (cached) void repositories.refetch();
  } : undefined;
  const manage = canProject(project, 'manage') && rows && !rows.some(row => row.can_manage === false);
  const current = editing && rows?.find(row => row.code === editing.code);
  const changed = current && current.updated_at !== editing?.updated_at ? current : undefined;
  const base = repositoryFields(editing);
  const dirty = !sameDraftValue(form, base);
  const guard = useDraftGuard(dirty, t('有未保存的修改，确定放弃吗？'));
  if (confirming && (!manage || retryRead || !rows?.some(row => row.code === confirming.code
    && row.status === 'active' && row.updated_at === confirming.updated_at))) {
    setConfirming(undefined);
  }
  if ((editing || form !== empty) && (!manage || (editing && !current))) {
    setEditing(undefined);
    setForm(empty);
  }
  const refresh = () => client.invalidateQueries({ queryKey });
  const save = useMutation({
    mutationFn: async ({ editing, input }: { editing?: ProjectRepository; input: SaveProjectRepositoryInput }) => {
      const saved = editing
        ? await updateProjectRepository(editing.code, repositoryChanges(editing, input))
        : await createProjectRepository(project.code, input);
      if (!saved.code || saved.project_code !== project.code || (editing && saved.code !== editing.code)) {
        throw new ApiError('repository_mismatch', t('仓库与当前项目不匹配，请重新同步。'), 502);
      }
      return saved;
    },
    onSuccess: async saved => {
      setEditing(undefined);
      setForm(empty);
      await refresh();
      onCreated?.(saved);
    },
    onError: error => {
      if (conflict(error) || (error instanceof ApiError && error.code === 'repository_remote_duplicate')) return refresh();
    },
  });
  const archive = useMutation({
    mutationFn: (repository: ProjectRepository) => updateProjectRepository(repository.code, {
      status: repository.status === 'active' ? 'archived' : 'active', expected_updated_at: repository.updated_at,
    }),
    onSuccess: () => { setConfirming(undefined); return refresh(); },
    onError: error => {
      if (!conflict(error)) return;
      setConfirming(undefined);
      return refresh();
    },
  });
  const pending = save.isPending || archive.isPending;
  const stale = Boolean(changed || conflict(save.error));
  const valid = form.name.trim() && form.remote_url.trim() && !retryRead && !stale && (!editing || dirty);
  function edit(repository?: ProjectRepository) {
    if (pending || !guard.confirmDiscard()) return;
    save.reset();
    setConfirming(undefined);
    setEditing(repository);
    setForm(repositoryFields(repository));
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!manage || pending || !valid) return;
    save.mutate({ editing, input: {
      name: form.name.trim(), purpose: form.purpose.trim() || null, remote_url: form.remote_url.trim(),
      default_branch: form.default_branch.trim() || null,
    } });
  }
  const projectCode = safeCode(project.code);
  return <WorkspaceDialog id="project-repositories-dialog" title={t(onCreated ? '新增代码仓库' : '项目代码仓库')} description={project.name}
    onClose={() => { if (!pending && guard.confirmDiscard()) onClose(); }} dismissDisabled={pending} size="wide">
    {repositories.isLoading && <p role="status" className="ui-help">{t('正在读取代码仓库…')}</p>}
    {repositories.error && !cached && <p role="alert" className="text-sm text-rose-700">{userFacingError(repositories.error)}
      <button type="button" className="ui-next-action ml-2" onClick={() => void repositories.refetch()}>{t('重试')}</button>
    </p>}
    <TaskSyncBoundary retry={retryRead}>
    <div className="space-y-4">
      {!onCreated && rows?.length === 0 &&
        <p className="ui-help">{t('尚未配置代码仓库。产品与设计工作空间仍可正常使用。')}</p>}
      {!onCreated && rows?.map(repository => <section key={repository.code} className="space-y-2 rounded-xl border border-slate-200 p-4">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="break-words font-semibold text-slate-900">{repository.name}
              {repository.status !== 'active' && <span className="ui-meta ml-2">{t('已归档')}</span>}
            </h3>
            <p className="ui-help mt-1 break-words">{repository.purpose || t('未填写用途')} {t('· 默认分支')} {repository.default_branch || t('由 Git remote 决定')}</p>
          </div>
          {manage && <div className="flex flex-wrap gap-1.5">
            <button type="button" disabled={pending} onClick={() => edit(repository)} className="ui-button ui-button-secondary ui-button-compact">{t('编辑')}</button>
            {confirming?.code === repository.code && confirming.updated_at === repository.updated_at && !retryRead ? <>
              <button type="button" disabled={pending} onClick={() => setConfirming(undefined)} className="ui-button ui-button-secondary ui-button-compact">{t('取消')}</button>
              <button type="button" disabled={pending} onClick={() => archive.mutate(confirming)} className="ui-button ui-button-danger ui-button-compact">{t('确认归档')}</button>
            </> : <button type="button" disabled={pending} onClick={() => {
              archive.reset();
              if (repository.status === 'active') setConfirming(repository);
              else archive.mutate(repository);
            }} className="ui-button ui-button-secondary ui-button-compact">{repository.status === 'active' ? t("归档") : t("启用仓库")}</button>}
          </div>}
        </header>
        <code className="block select-all break-all rounded-md bg-slate-50 px-2 py-1 text-xs text-slate-600">{repository.remote_url}</code>
        {repository.status === 'active' && projectCode && safeCode(repository.code) &&
          <RepositoryCommands projectCode={projectCode} code={repository.code} />}
      </section>)}
      {archive.error && <p role="alert" className="text-xs text-red-700">{userFacingError(archive.error, 'write')}</p>}
      {manage && <form onSubmit={submit} className={onCreated ? undefined : "rounded-xl border border-slate-200 bg-slate-50 p-4"}>
        <header className="flex flex-wrap items-center justify-between gap-2">
          {!onCreated && <h3 className="ui-section-title">{t(editing ? '编辑代码仓库' : '新增代码仓库')}</h3>}
          {editing && <button type="button" disabled={pending} className="ui-button ui-button-secondary" onClick={() => edit()}>{t('取消编辑')}</button>}
        </header>
        <p className="ui-help mt-1">{t('地址不能包含账号、密码或访问 Token。')}</p>
        {onCreated && <p className="ui-help mt-1">{t('登记后将返回测试资料，保留当前填写的内容。')}</p>}
        <fieldset disabled={pending} className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold text-slate-700">{t('仓库名称')}
            <input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder={t('例如：管理端 Web')} className="form-control mt-1.5" /></label>
          <label className="text-sm font-semibold text-slate-700">{t('默认分支')}
            <input value={form.default_branch} onChange={event => setForm({ ...form, default_branch: event.target.value })} placeholder="main" className="form-control mt-1.5" /></label>
          <label className="text-sm font-semibold text-slate-700 sm:col-span-2">{t('Git 地址')}
            <input required value={form.remote_url} onChange={event => setForm({ ...form, remote_url: event.target.value })} placeholder="git@host:team/repository.git" className="form-control mt-1.5 font-mono" /></label>
          <label className="text-sm font-semibold text-slate-700 sm:col-span-2">{t('用途说明')}
            <input value={form.purpose} onChange={event => setForm({ ...form, purpose: event.target.value })} placeholder={t('例如：接口与回归测试')} className="form-control mt-1.5" /></label>
        </fieldset>
        {changed && <div className="mt-3 space-y-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
          <p role="alert">{t('仓库信息已变更，请核对后再保存。')} {changed.status === 'archived' && t('已归档')}</p>
          <DraftChanges key={changed.updated_at} base={base} draft={form} latest={repositoryFields(changed)} labels={fieldLabels}
            onMerge={merged => { setEditing(changed); setForm(merged); save.reset(); }} />
        </div>}
        {save.error && !changed && <p role="alert" className="mt-3 text-xs text-rose-700">{userFacingError(save.error, 'write')}
          {conflict(save.error) && <button type="button" className="ui-next-action ml-2" onClick={() => void refresh()}>{t('重新同步')}</button>}
        </p>}
        <div className="mt-4 flex justify-end"><button disabled={pending || !valid} className="ui-button ui-button-primary">
          {t(save.isPending ? '保存中…' : editing ? '保存修改' : '新增仓库')}</button></div>
      </form>}
    </div>
    </TaskSyncBoundary>
  </WorkspaceDialog>;
}

function RepositoryCommands({ projectCode, code }: { projectCode: string; code: string }) {
  return <details className="space-y-2">
    <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('在本机使用此仓库')}</summary>
    <LocalProjectBinding projectCode={projectCode}>
      <a className="ui-next-action" href={agentFleetWorkspacePath({ projectCode, agentReturnPath: projectRepositoriesWorkspacePath(projectCode) },
        { drawer: 'connect', setup: 'local' })}>{t('接入本机 CLI')}</a>
    </LocalProjectBinding>
    <p className="ui-help">{t('需要新副本时，检出到工作目录的 code 文件夹。')}</p>
    <CopyCommand command={`tsp repository clone ${code}`} />
    <p className="ui-help">{t('已有本地副本时，跳过检出，改用下面的命令。将路径换成本地仓库根目录，确认 origin 与登记地址一致。')}</p>
    <CopyCommand command={`tsp repository attach ${code} --dir "./code/my-repo"`} />
  </details>;
}
