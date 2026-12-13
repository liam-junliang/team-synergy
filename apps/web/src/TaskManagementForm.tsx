import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { cancelTask, listRequirements, updateTaskContract, type TaskDetail, type UpdateTaskContractInput } from './api';
import { ApiError } from './apiError';
import { t } from './i18n.ts';
import { useDraftGuard } from './useDraftGuard';
import { AcceptanceFields } from './AcceptanceFields';
import {
  contractDraft, contractUpdate, hasDraftChanges, type ContractField, type TaskContractDraft,
} from './taskContractDraft';
import { DraftChanges } from './DraftChanges';
import { refreshTask } from './taskRefresh';

const labels: Record<ContractField, string> = {
  title: '任务标题', brief: '执行简报', acceptance: '验收标准',
  validation: '验证方法', paths: '可写范围', requirements: '关联需求（可多选）',
};

function showField(value: TaskContractDraft[ContractField]) {
  if (typeof value === 'string') return value || t('未填写');
  return value.map(row => typeof row === 'string' ? row : row.id + ' · ' + row.text).join('\n') || t('未填写');
}

function ContractFields({ task, draft, onChange }: {
  task: TaskDetail; draft: TaskContractDraft; onChange: (values: TaskContractDraft) => void;
}) {
  const requirements = useQuery({
    queryKey: ['requirements', task.project_code], queryFn: () => listRequirements(task.project_code),
  });
  const update = (values: Partial<TaskContractDraft>) => onChange({ ...draft, ...values });
  return <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,0.85fr)]">
    <div className="min-w-0 space-y-4">
      <label className="ui-field-label block">{t('任务标题')}
        <input className="form-control mt-1 w-full" autoFocus required value={draft.title}
          onChange={event => update({ title: event.target.value })} />
      </label>
      <label className="ui-field-label block">{t('执行简报')}
        <textarea className="form-control mt-1 h-auto w-full resize-y" rows={7} value={draft.brief}
          onChange={event => update({ brief: event.target.value })} />
      </label>
      <fieldset className="min-w-0 space-y-1">
        <legend className="ui-field-label">{t('关联需求（可多选）')}</legend>
        {requirements.isPending ? <p className="ui-help" role="status">{t('正在加载…')}</p>
          : requirements.isError ? <p role="alert" className="ui-help">
            {t('暂时无法读取需求。未修改的关联将保留。')}{' '}
            <button type="button" className="ui-next-action" onClick={() => void requirements.refetch()}>{t('重试')}</button>
          </p> : requirements.data.length ? <div className="max-h-40 space-y-2 overflow-auto rounded-lg border border-slate-200 p-3">
            {requirements.data.map(req => <label key={req.code} className="flex items-start gap-2 text-sm text-slate-700">
              <input type="checkbox" className="mt-1 accent-cyan-700" checked={draft.requirements.includes(req.code)}
                onChange={event => update({ requirements: event.target.checked ? [...draft.requirements, req.code]
                  : draft.requirements.filter(code => code !== req.code) })} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{req.title}
                <code className="ml-2 text-xs text-slate-500">{req.code}</code>
              </span>
            </label>)}
          </div> : <p className="ui-help">{t('暂无可关联需求。')}</p>}
      </fieldset>
    </div>
    <div className="min-w-0 space-y-4">
      <AcceptanceFields mode="edit" criteria={draft.acceptance} onChange={acceptance => update({ acceptance })} />
      {(['validation', 'paths'] as const).map(key => <label key={key} className="ui-field-label block">
        {t(labels[key])} <span className="ui-help">{t('（每行一个）')}</span>
        <textarea value={draft[key]} rows={2} className="form-control mt-1 h-auto w-full resize-y font-mono text-xs"
          onChange={event => update({ [key]: event.target.value })} />
      </label>)}
    </div>
  </div>;
}

export function TaskManagementForm({ action, original, current, onBack, onClose }: {
  action: 'edit' | 'cancel';
  original: TaskDetail;
  current: TaskDetail;
  onBack: () => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const editing = action === 'edit';
  const [base, setBase] = useState(original);
  const [draft, setDraft] = useState(() => contractDraft(original));
  const [reason, setReason] = useState('');
  const dirty = editing ? hasDraftChanges(base, draft) : Boolean(reason);
  const guard = useDraftGuard(dirty, t('任务有未保存的修改，确定放弃吗？'));
  const save = useMutation({
    mutationKey: ['task-action', original.code],
    mutationFn: (command: UpdateTaskContractInput | { base_snapshot: number; reason?: string }) =>
      'title' in command ? updateTaskContract(original.code, command) : cancelTask(original.code, command),
    onSuccess: updated => {
      guard.markSaved();
      client.setQueryData(['task', original.code], updated);
      void refreshTask(client, updated);
      void client.invalidateQueries({ queryKey: ['requirements', original.project_code] });
      if (editing) onBack();
      else onClose();
    },
    onError: () => { void refreshTask(client, original); },
  });
  const stale = current.base_snapshot !== base.base_snapshot;
  const executable = ['draft', 'ready', 'assigned'].includes(current.status);
  const failedVersion = save.error instanceof ApiError && save.error.code === 'base_snapshot_mismatch';
  const command = editing ? contractUpdate(base, draft) : { base_snapshot: base.base_snapshot, reason: reason.trim() || undefined };
  const disabled = stale || !executable || save.isPending || failedVersion || !command || (editing && !dirty);
  return <form aria-label={t(editing ? '编辑任务' : '取消任务')} className="space-y-4 bg-white p-4 sm:p-5"
    onSubmit={event => { event.preventDefault(); if (command && !disabled) save.mutate(command); }}>
    <div>
      <h2 className="font-semibold text-slate-900">{t(editing ? '编辑任务' : '取消这个任务？')}</h2>
      <p className="ui-help mt-1 [overflow-wrap:anywhere]">{base.title} · {t('快照')} #{base.base_snapshot}</p>
    </div>
    {stale && <div className="space-y-2 rounded-lg bg-amber-50 p-3 text-sm leading-6 text-amber-950">
      <p role="alert">{t('任务已从 #{before} 更新到 #{after}，草稿已保留。', {
        before: base.base_snapshot, after: current.base_snapshot,
      })}</p>
      {editing && executable ? <DraftChanges key={current.base_snapshot} labels={labels}
        base={contractDraft(base)} draft={draft} latest={contractDraft(current)} format={(_, value) => showField(value)}
        onMerge={merged => { setBase(current); setDraft(merged); save.reset(); }} />
        : <p>{t('请返回详情，核对最新内容和可用操作。')}</p>}
    </div>}
    {!stale && base.base_snapshot !== original.base_snapshot && <p role="status" className="rounded-lg bg-cyan-50 p-3 text-sm text-cyan-950">
      {t(dirty ? '草稿已合并。请核对内容，确认后保存。' : '已采用最新内容，无需重复保存。')}
    </p>}
    <fieldset disabled={save.isPending} className="min-w-0">
      {editing ? <ContractFields task={base} draft={draft} onChange={setDraft} /> : <>
        <p className="text-sm leading-6 text-slate-700">{t('任务会保留在看板“已取消”列和审计记录中，但不能再被领取或执行。')}</p>
        <label className="ui-field-label mt-4 block">{t('取消原因（可选）')}
          <textarea className="form-control mt-1 h-auto w-full" rows={3} value={reason}
            onChange={event => setReason(event.target.value)} />
        </label>
      </>}
    </fieldset>
    {save.isError && !stale && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
      {t(failedVersion ? '任务已更新，请核对最新状态后重新操作。'
        : save.error instanceof ApiError && save.error.status === 403 ? '权限已变化，请核对项目成员权限。'
          : '暂时无法确认操作结果，请核对任务状态后重试。')}
    </p>}
    <div className="sticky bottom-0 -mx-4 -mb-4 flex flex-wrap justify-end gap-2 border-t border-slate-200 bg-white px-4 py-3 sm:-mx-5 sm:-mb-5 sm:px-5">
      <button type="button" className="ui-button ui-button-secondary" disabled={save.isPending}
        onClick={() => { if (guard.confirmDiscard()) onBack(); }}>{t('返回详情')}</button>
      <button type="submit" disabled={disabled} className={`ui-button ${editing ? 'ui-button-primary' : 'ui-button-danger'}`}>
        {t(save.isPending ? editing ? '保存中…' : '取消中…' : editing ? '保存修改' : '确认取消任务')}
      </button>
    </div>
  </form>;
}
