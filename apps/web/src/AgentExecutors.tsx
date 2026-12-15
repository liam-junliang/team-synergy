import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import {
  AgentExecutorHarnessSchema, AgentExecutorRoleSchema, type AgentExecutorRole, type AgentExecutorSummary, type AgentWakeStatus,
} from '../../../packages/contracts/src/agent-network';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { agentHarnessLabels } from './AgentRegistrationFields';
import { disconnectAgentExecutor, releaseAgentExecutors, updateAgentExecutor } from './agentNetworkApi';
import { formatDateTime, t } from './i18n';
import { SkillError } from './SkillShared';
import { WorkspaceDialog } from './WorkspaceDialog';

export const wakeLabels: Record<AgentWakeStatus, string> = {
  disabled: '未启用唤醒', starting: '正在启动监听', listening: '监听中', responding: '正在应答',
  manual: '手动应答', unsupported: '不支持唤醒', unavailable: '监听不可用', model_required: '需配置模型',
  limit_reached: '已达当日上限', stopped: '监听已停止',
};
const roles: Record<AgentExecutorRole, string> = { fixed: '固定执行器', preferred: '首选执行器', backup: '备用执行器' };
const actions = { pause: '暂停执行器', resume: '恢复执行器', fixed: '设为固定', preferred: '设为首选', disconnect: '断开执行器' };
type Action = keyof typeof actions;
type Change = { code: string; action: Action } | { action: 'release' };

function listenerIssue(device: AgentExecutorSummary) {
  const status = device.status;
  return status && status !== 'listening' && status !== 'responding' && Object.hasOwn(wakeLabels, status)
    ? t(wakeLabels[status]) : undefined;
}

function routingStatus(devices: AgentExecutorSummary[]) {
  const primary = devices.find(device => device.role !== 'backup');
  if (!primary) return t('请指定固定或首选执行器');
  const active = devices.find(device => device.state === 'ready' && device.online && !device.paused);
  if (active) return t(active.role === 'backup' ? '备用接管' : '当前执行器') + ' · ' + active.device_name;
  if (primary.paused) return t('主执行器已暂停');
  const issue = listenerIssue(primary);
  if (issue) return issue;
  if (!primary.online && primary.role === 'fixed') return t('固定执行器离线');
  return t('暂无可用执行器');
}

function changeNotice(action: Action, device: AgentExecutorSummary, primary?: AgentExecutorSummary) {
  if (action === 'disconnect') return t(device.role === 'backup'
    ? '此设备将退出本项目的后台协作。重新接入需要在该设备上运行命令。'
    : '断开后，本项目的备用执行器不会自动转为主执行器。重新接入需要在该设备上运行命令。');
  if (action === 'pause') return t(device.role === 'backup'
    ? '暂停后，此执行器不再接管新请求。本机后台服务仍会运行。'
    : '暂停主执行器会暂停本项目的后台协作，备用执行器也不会接管。本机后台服务仍会运行。');
  if (action === 'resume') return t('恢复后，此执行器可按当前角色和收件规则处理请求。');
  const policy = action === 'fixed' ? t('仅在此设备处理。离线时等待，不自动切换。')
    : t('优先使用此设备。不可用时允许已启用的备用执行器接管。');
  return primary && primary !== device
    ? policy + ' ' + t('原主执行器「{device}」将转为已暂停的备用执行器。', { device: primary.device_name }) : policy;
}

function EventTime({ label, value }: { label: string; value: string | null }) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return <span>{label} <time dateTime={value}>{formatDateTime(value)}</time></span>;
}

export function AgentExecutors({ agentCode, handle, projectCode, projectName, managed, executors, refresh }: {
  agentCode: string; handle: string; projectCode: string; projectName: string; managed?: boolean;
  executors: AgentExecutorSummary[]; refresh: () => Promise<void>;
}) {
  const id = useId();
  const [change, setChange] = useState<Change>();
  const devices = executors.filter(device => device?.project_code === projectCode && isPublicCode(device.executor_code)
    && typeof device.device_name === 'string' && typeof device.online === 'boolean' && typeof device.paused === 'boolean'
    && AgentExecutorHarnessSchema.safeParse(device.harness_kind).success && AgentExecutorRoleSchema.safeParse(device.role).success);
  const canRelease = managed === true && executors.length === 0;
  const target = change && change.action !== 'release' ? devices.find(device => device.executor_code === change.code) : undefined;
  const apply = useMutation({
    mutationFn: async (request: Change) => {
      if (request.action === 'release') {
        await releaseAgentExecutors(agentCode, projectCode);
        return;
      }
      const { code, action } = request;
      if (action === 'disconnect') await disconnectAgentExecutor(agentCode, code);
      else await updateAgentExecutor(agentCode, code, action === 'fixed' || action === 'preferred'
        ? { role: action } : { paused: action === 'pause' });
    },
    onSuccess: async () => { await refresh(); setChange(undefined); },
    gcTime: 0,
  });
  const close = () => { if (!apply.isPending) { setChange(undefined); apply.reset(); } };
  if (!canRelease && !devices.length) return <p className="ui-help">{t('尚未接入后台执行器。在「本机接入」选择后台协作。')}</p>;
  const restore = t('恢复客户端自动应答');
  const panel = canRelease ? <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950">
    <p>{t('后台协作已停止，客户端不会自动接管。')}</p>
    <button type="button" className="ui-next-action" onClick={() => setChange({ action: 'release' })}>{restore}</button>
  </div> : <details className="min-w-0 rounded-lg border border-slate-200 text-sm">
    <summary className="cursor-pointer rounded-lg bg-slate-50 px-3 py-2 text-slate-700 [overflow-wrap:anywhere]">
      <strong>{t('后台协作')}</strong> · {routingStatus(devices)}
    </summary>
    <ul className="divide-y divide-slate-200 px-3">
      {devices.map(device => {
        const available: Action[] = [device.paused ? 'resume' : 'pause'];
        if (!device.paused && device.role !== 'fixed') available.push('fixed');
        if (!device.paused && device.role !== 'preferred') available.push('preferred');
        available.push('disconnect');
        const status = device.status && Object.hasOwn(wakeLabels, device.status) ? wakeLabels[device.status] : '唤醒状态未知';
        const issue = listenerIssue(device);
        return <li key={device.executor_code} className="space-y-1.5 py-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <strong className="text-slate-900 [overflow-wrap:anywhere]">{device.device_name}</strong>
            <span className="text-xs font-semibold text-slate-600">{t(agentHarnessLabels[device.harness_kind])} · {t(roles[device.role])}</span>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${!device.online || device.paused
              ? 'bg-amber-50 text-amber-900' : device.state === 'ready' ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}>
              {device.paused ? t('已暂停') : !device.online ? issue ?? t('离线') : t(device.state === 'ready' ? '当前执行器' : '待命')}
            </span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs leading-5 text-slate-600">
            {device.online && <span>{t('在线')} · {t(status)}</span>}
            <EventTime label={t('最后心跳')} value={device.last_heartbeat_at} />
            <EventTime label={t('最近自动应答')} value={device.last_auto_reply_at} />
          </div>
          <div role="group" aria-label={device.device_name} className="flex flex-wrap gap-x-4 gap-y-1">
            {available.map(action => <button key={action} type="button" disabled={apply.isPending}
              className={`min-h-8 text-xs font-semibold hover:underline ${action === 'disconnect' ? 'text-rose-700' : 'text-cyan-800'}`}
              onClick={() => setChange({ code: device.executor_code, action })}>{t(actions[action])}</button>)}
          </div>
        </li>;
      })}
    </ul>
  </details>;
  return <>
    {panel}
    {change && (change.action === 'release' ? canRelease : target) && <WorkspaceDialog id={id}
      title={change.action === 'release' ? restore : t(actions[change.action])} onClose={close} dismissDisabled={apply.isPending}
      description={[handle, projectName, target?.device_name, target && t(agentHarnessLabels[target.harness_kind])].filter(Boolean).join(' · ')}
      footer={<div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={apply.isPending} onClick={close}>{t('取消')}</button>
        <button type="button" className="ui-button ui-button-primary" disabled={apply.isPending} onClick={() => apply.mutate(change)}>
          {t(apply.isPending ? '处理中…' : '确认')}
        </button>
      </div>}>
      <div className="space-y-3 text-sm leading-6 text-slate-700">
        <p>{change.action === 'release'
          ? t('允许普通客户端或旧插件按收件规则自动应答本项目的请求。此操作不会恢复项目共享。若其他项目仍由后台管理，本人分身私聊继续由后台调度。')
          : target && changeNotice(change.action, target, devices.find(device => device.role !== 'backup'))}</p>
        <SkillError error={apply.error} />
      </div>
    </WorkspaceDialog>}
  </>;
}
