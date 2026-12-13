import { t } from './i18n';
import type { CreateMcpConnectionInput, McpAuthorizationRequest } from './mcpConnectionsApi';

type Permissions = Required<Omit<CreateMcpConnectionInput, 'name'>>;
export const defaultMcpPermissions: Permissions = {
  allowTaskWrite: false, allowWorkspaceWrite: false, allowPersonalMemory: false,
  allowPersonalExperienceWrite: false, allowProjectExperienceWrite: false, allowPersonalPlugins: false,
};

export function McpPermissionFields({ permissions, onChange, request, agentBound, disabled }: {
  permissions: Permissions;
  onChange: (next: Permissions) => void;
  request?: McpAuthorizationRequest;
  agentBound?: boolean;
  disabled: boolean;
}) {
  function change(key: keyof Permissions, enabled: boolean) {
    const next = { ...permissions, [key]: enabled };
    if (!next.allowPersonalMemory) next.allowPersonalExperienceWrite = false;
    onChange(next);
  }
  const choices = [
    { key: 'allowTaskWrite', requested: request?.requestedTaskWrite, name: t('任务协作'),
      detail: t('按项目角色创建、发布、分派、领取或取消任务，提交证据、登记测试、改派验收人、验收和关闭任务。') },
    { key: 'allowWorkspaceWrite', requested: request?.requestedWorkspaceWrite, name: t(agentBound ? '管理项目' : '管理团队和项目'),
      detail: t(agentBound ? '按你的项目角色管理已共享项目的成员、仓库、资料和业务记录。' : '允许按当前角色创建团队和项目，管理成员与仓库，并更新项目资料和业务记录。') },
    { key: 'allowPersonalMemory', requested: request?.requestedPersonalMemory, name: t('读取个人记忆'),
      label: t('允许读取我的账号偏好和个人经验') },
    { key: 'allowPersonalExperienceWrite', requested: request?.requestedPersonalExperienceWrite, name: t('写入个人经验'),
      label: t('允许写入我的个人经验（需先允许读取）') },
    { key: 'allowProjectExperienceWrite', requested: request?.requestedProjectExperienceWrite, name: t('写入项目经验'),
      label: t('允许在可编辑的项目中写入共享经验') },
    { key: 'allowPersonalPlugins', requested: request?.requestedPersonalPlugins, name: t('查看插件清单'),
      label: t('允许查看我的插件清单') },
  ] as const;
  const selected = choices.filter(option => permissions[option.key]);
  return <fieldset disabled={disabled} className="min-w-0 space-y-3 text-sm text-slate-700">
    <legend className="ui-section-title">{t('连接权限')}</legend>
    <p className="text-sm leading-6">{t(agentBound
      ? '分身只能读取你有权访问且已共享给它的项目资料、代码和共享记忆。以下权限均可选。'
      : '默认可读取有权访问的项目资料、代码和共享记忆。以下权限均可选。')}</p>
    <div className="divide-y divide-slate-200 rounded-xl border border-slate-200">
      {choices.map(option => {
        const unavailable = option.key === 'allowPersonalExperienceWrite' && !permissions.allowPersonalMemory;
        return <label key={option.key} className={`flex items-start gap-2.5 p-3 first:rounded-t-xl last:rounded-b-xl ${unavailable ? 'cursor-not-allowed text-slate-500' : 'cursor-pointer hover:bg-slate-50'}`}>
          <input type="checkbox" name={option.key} className="mt-0.5 size-4 shrink-0 accent-cyan-700"
            checked={permissions[option.key]} disabled={unavailable} onChange={event => change(option.key, event.target.checked)} />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              {'label' in option ? option.label : <strong className="font-semibold text-slate-900">{option.name}</strong>}
              {option.requested && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">{t('客户端申请')}</span>}
            </span>
            {'detail' in option && <span className="mt-1 block text-xs leading-5 text-slate-600">{option.detail}</span>}
          </span>
        </label>;
      })}
    </div>
    <div role="status" aria-atomic="true" className="rounded-lg bg-cyan-50 px-3 py-2 text-sm leading-6 text-cyan-950">
      <strong className="mr-2 font-semibold">{t('本次授权')}</strong>
      {[...(agentBound ? [t('读取已共享项目'), t('收发协作消息')] : [t('读取项目')]), ...selected.map(option => option.name)].join(' · ')}
      {!selected.length && <span className="ml-2 text-xs">{t('未选择额外权限')}</span>}
    </div>
  </fieldset>;
}
