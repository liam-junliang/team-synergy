import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFeature, listMembers, type Feature, type ProjectSummary } from './api';
import { ApiError } from './apiError';
import { t } from './i18n';
import { useCopy } from './SkillShared';
import { TaskRefreshWarning } from './taskRefresh';
import { WorkspaceFormDialog } from './WorkspaceDialog';
import { Field } from './WorkspaceFeedback';
import { projectHomeWorkspacePath, projectRepositoriesWorkspacePath, workspaceShareUrl } from './workspaceRouting';

type Purpose = 'task' | 'defect' | 'test-failure';

export function QuickFeatureDialog({ project, purpose, retry, onEdit, onCreated, onClose }: {
  project: Pick<ProjectSummary, 'code' | 'name'>;
  purpose: Purpose;
  retry?: () => void;
  onEdit?: () => void;
  onCreated: (created: Feature) => void;
  onClose: () => void;
}) {
  const projectCode = project.code;
  const client = useQueryClient();
  const [title, setTitle] = useState('');
  const add = useMutation({
    mutationFn: () => createFeature({ project_code: projectCode, title: title.trim() }),
    onSuccess: created => {
      client.setQueryData<Feature[]>(['features', projectCode], (previous = []) => [
        ...previous.filter(item => item.code !== created.code), created,
      ]);
      void client.invalidateQueries({ queryKey: ['project-modules', projectCode] });
      onCreated(created);
    },
    onError: error => {
      if (error instanceof ApiError && error.status === 403) {
        void client.invalidateQueries({ queryKey: ['project', projectCode] });
      }
    },
  });
  return <WorkspaceFormDialog size="default" title={t(purpose !== 'task' ? '先确定缺陷所属的功能' : '先确定任务所属的功能')}
    description={t(purpose === 'test-failure' ? '添加到「{name}」后，将返回缺陷草稿并选中该功能。' : purpose === 'defect' ? '功能会保存到「{name}」。下一步填写复现步骤和证据。' : '功能会保存到「{name}」，供其他任务复用。下一步填写任务目标和验收标准。', { name: project.name })}
    dirty={Boolean(title)} onClose={onClose} pending={add.isPending} submitLabel={t('创建功能并继续')}
    submitDisabled={!title.trim() || Boolean(retry)} onSubmit={() => add.mutate()}>
    <Field label={t('功能名称')}>
      <input className="form-control w-full" value={title} onChange={event => { onEdit?.(); setTitle(event.target.value); }}
        required autoFocus placeholder={t('例如，订单导入')} />
    </Field>
    {retry && <TaskRefreshWarning retry={retry} />}
    {add.error && <p role="alert" className="mt-3 text-sm text-rose-800">
      {add.error instanceof ApiError && ['feature_forbidden', 'project_forbidden'].includes(add.error.code)
        ? t('权限已变化，请核对项目成员权限。') : t('未能确认保存结果。请先检查项目中是否已有同名记录，再重试。')}{' '}
      <a className="ui-next-action" href={projectHomeWorkspacePath(projectCode, 'structure')}>{t('查看项目功能')}</a>
    </p>}
  </WorkspaceFormDialog>;
}

export function RequestProjectSetup({ project, refreshing, refresh, purpose = 'task' }: {
  project: ProjectSummary; refreshing: boolean; refresh: () => void; purpose?: Purpose | 'test-repository';
}) {
  const members = useQuery({ queryKey: ['members', project.code], queryFn: () => listMembers(project.code) });
  const managers = members.isSuccess ? members.data.filter(member =>
    ['owner', 'admin'].includes(member.effective_role ?? member.role)) : [];
  const repository = purpose === 'test-repository';
  const path = repository ? projectRepositoriesWorkspacePath(project.code) : projectHomeWorkspacePath(project.code, 'structure');
  const url = typeof window === 'undefined' ? path : workspaceShareUrl(path, window.location.origin);
  const request = t(repository ? '请在「{name}」登记测试资料所在的 Git 仓库。' : purpose !== 'task'
    ? '我想在「{name}」提交一个缺陷，请先在项目中添加可用的功能。'
    : '我想在「{name}」提交一个任务草稿，请先在项目中添加可用的功能。', { name: project.name }) + '\n' + url;
  const { copy, status } = useCopy(request, t('请选中上方文字手动复制。'));
  return <div className="space-y-3">
    <h3 className="font-semibold text-slate-900">{t(repository ? '请项目负责人或管理员登记仓库'
      : purpose !== 'task' ? '缺陷需要关联一个功能' : '任务需要关联一个功能')}</h3>
    <p className="text-sm leading-6 text-slate-600">{t(repository ? '将下方请求发给负责人。仓库登记后，刷新列表即可继续。'
      : '项目还没有可用功能。请将下方请求发给项目负责人或管理员，添加后刷新即可继续。')}</p>
    {managers.length > 0 && <p className="text-sm text-slate-700 [overflow-wrap:anywhere]">
      {t('可联系')} · {managers.map(member => member.display_name).join(' / ')}
    </p>}
    <p className="select-all whitespace-pre-line rounded-lg bg-slate-50 p-3 text-sm leading-6 text-slate-800 [overflow-wrap:anywhere]">{request}</p>
    <div className="flex flex-wrap gap-2">
      <button type="button" className="ui-button ui-button-primary" onClick={() => void copy()}>{t('复制请求')}</button>
      <button type="button" className="ui-button ui-button-secondary" disabled={refreshing} onClick={refresh}>
        {repository ? t(refreshing ? '正在读取代码仓库…' : '刷新仓库列表') : t(refreshing ? '正在读取项目功能…' : '刷新功能列表')}
      </button>
        {!repository && <a className="ui-button ui-button-secondary" href={projectHomeWorkspacePath(project.code)}>{t('返回项目')}</a>}
    </div>
    <p role="status" className="text-sm text-slate-600 empty:hidden">{status}</p>
  </div>;
}
