import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createTask, listFeatures, type CreateTaskInput, type Feature, type ProjectSummary } from './api';
import { ApiError } from './apiError';
import { t } from './i18n';
import { canProject } from './projectManagement';
import { PROFILE_META } from './status';
import { useLocale } from './useLocale';
import { useDraftGuard } from './useDraftGuard';
import { createTaskAttempt } from './taskCreation';
import { QuickFeatureDialog, RequestProjectSetup } from './FeatureSetup';
import { refreshProjectTasks, TaskSyncBoundary } from './taskRefresh';
import { WorkspaceDialog } from './WorkspaceDialog';
import { navigateWorkspace } from './workspaceNavigation';
import { requirementWorkspacePath, taskWorkspacePath } from './workspaceRouting';

interface DraftValues { title: string; brief: string; acceptance: string; profile: CreateTaskInput['profile'] }

export function draftInput(feature: Feature | undefined, values: DraftValues): CreateTaskInput | null {
  const title = values.title.trim();
  const brief = values.brief.trim();
  const acceptance = values.acceptance.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .map((text, index) => ({ id: 'AC-' + (index + 1), text }));
  if (!feature?.code || feature.status === 'archived' || !title || !acceptance.length) return null;
  return { feature_code: feature.code, title, ...(brief ? { brief } : {}), profile: values.profile, source: 'ad-hoc', acceptance };
}

export function TaskDraftDialog({ project, initialFeatureCode, onClose, retryBoard }: {
  project: ProjectSummary; initialFeatureCode?: string; onClose: () => void; retryBoard?: () => void;
}) {
  useLocale();
  const client = useQueryClient();
  const projectCode = project.code;
  const canWrite = canProject(project, 'write');
  const canManage = canProject(project, 'manage');
  const [featureCode, setFeatureCode] = useState(initialFeatureCode ?? '');
  const [addingFeature, setAddingFeature] = useState(false);
  const [values, setValues] = useState<DraftValues>({ title: '', brief: '', acceptance: '', profile: 'builder' });
  const changed = Boolean(values.title || values.brief || values.acceptance || values.profile !== 'builder');
  const guard = useDraftGuard(changed, t('任务有未保存的修改，确定放弃吗？'));
  const features = useQuery({ queryKey: ['features', projectCode], queryFn: () => listFeatures(projectCode), enabled: canWrite });
  const available = (features.data ?? []).filter(item => item.project_code === projectCode && item.status !== 'archived');
  const feature = featureCode ? available.find(item => item.code === featureCode) : available.length === 1 ? available[0] : undefined;
  const draft = draftInput(feature, values);
  const [prepare] = useState(createTaskAttempt);
  const save = useMutation({
    mutationFn: (input: CreateTaskInput) => createTask(prepare(input)),
    onSuccess: async (task, input) => {
      guard.markSaved();
      await refreshProjectTasks(client, projectCode);
      navigateWorkspace(taskWorkspacePath(projectCode, task.code, undefined, initialFeatureCode ? input.feature_code : undefined), { replace: true });
    },
  });
  const { isPending: busy, error } = save;
  if (canManage && features.isSuccess && (addingFeature || !available.length)) {
    return <QuickFeatureDialog project={project} purpose="task" retry={retryBoard}
      onEdit={() => setAddingFeature(true)}
      onClose={available.length ? () => setAddingFeature(false) : onClose}
      onCreated={created => { setFeatureCode(created.code); setAddingFeature(false); }} />;
  }
  return <WorkspaceDialog id="task-draft" title={t('新建任务')} size="wide" onClose={onClose} dismissDisabled={busy}
    description={t('当前项目为「{name}」。草稿保存后再分派，不会自动启动 Agent。', { name: project.name })}>
    <TaskSyncBoundary retry={retryBoard}>
    {!canWrite ? <p role="alert">{t('当前为只读权限，创建任务请联系项目负责人。')}</p>
      : features.isPending ? <p role="status">{t('正在读取项目功能…')}</p>
      : features.isError ? <p role="alert">{t('项目功能读取失败。')} <button type="button" className="ui-next-action" onClick={() => void features.refetch()}>{t('重试')}</button></p>
      : !available.length && !canManage ? <RequestProjectSetup project={project} refreshing={features.isFetching} refresh={() => void features.refetch()} />
      : <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (canWrite && draft && !busy) save.mutate(draft);
      }}>
        {canManage && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2.5 text-xs text-slate-600">
          {t('这里创建临时任务。已有正式需求时，可从清单拆解并保留关联。')}
          <a className="ui-next-action" href={requirementWorkspacePath(projectCode, { tab: 'checklist' })}>{t('从需求拆解')} →</a>
        </div>}
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-2">
                <label className="ui-field-label" htmlFor="draft-feature">{t('所属功能')}</label>
                {canManage && <button type="button" className="ui-next-action" onClick={() => { save.reset(); setAddingFeature(true); }}>{t('新建功能')}</button>}
              </div>
              {featureCode && !feature && <p role="alert" className="my-1 text-xs text-amber-800">{t('原功能已不可用，请重新选择所属功能。')}</p>}
              <select className="form-control mt-1 w-full" id="draft-feature" required value={feature?.code ?? ''} onChange={event => setFeatureCode(event.target.value)}>
                <option value="" disabled>{t('选择所属功能')}</option>
                {available.map(item => <option key={item.code} value={item.code}>{item.title}</option>)}
              </select>
            </div>
            <label className="ui-field-label">{t('执行角色')}
              <select className="form-control mt-1 w-full" value={values.profile}
                onChange={event => setValues({ ...values, profile: event.target.value as DraftValues['profile'] })}>
                {(['builder', 'planner', 'verifier'] as const).map(role => <option key={role} value={role}>{t(PROFILE_META[role])}</option>)}
              </select>
            </label>
          </div>
          <label className="ui-field-label">{t('任务标题')}
            <input className="form-control mt-1 w-full" autoFocus required value={values.title}
              onChange={event => setValues({ ...values, title: event.target.value })} placeholder={t('例如，导入时跳过重复订单')} />
          </label>
          <label className="ui-field-label">{t('任务说明（可选）')}
            <textarea rows={2} className="form-control mt-1 h-auto w-full resize-y" value={values.brief}
              onChange={event => setValues({ ...values, brief: event.target.value })} />
          </label>
          <label className="ui-field-label">{t('验收标准（每行一条）')}
            <textarea rows={3} className="form-control mt-1 h-auto w-full resize-y" required value={values.acceptance}
              onChange={event => setValues({ ...values, acceptance: event.target.value })} placeholder={t('例如，同一文件连续导入两次，订单总数不变')} />
          </label>
        </fieldset>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-4">
          <p className="ui-help">{t(canManage ? '创建后可在详情中分派任务。' : '创建后请项目负责人或管理员分派任务。')}</p>
          <button className="ui-button ui-button-primary" disabled={busy || !draft}>{busy ? t('保存中…') : t('创建草稿')}</button>
        </div>
      </form>}
    {error && <div role="alert" className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
      {error instanceof ApiError && ['feature_forbidden', 'create_task_forbidden', 'project_forbidden'].includes(error.code)
        ? t('权限已变化，请核对项目成员权限。') : t('未能确认保存结果。请先检查项目中是否已有同名记录，再重试。')}
    </div>}
    </TaskSyncBoundary>
  </WorkspaceDialog>;
}
