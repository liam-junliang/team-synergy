import { skipToken, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { agentFleetKey, getAgentRuntime, listRegisteredAgents } from './agentNetworkApi';
import { portrait } from './agentPortrait';
import { AgentWorkHistory } from './AgentWorkHistory';
import { safeCode } from './AgentStarter';
import { t } from './i18n';
import type { MemoryCenterView } from './memoryCenterApi';
import { SkillError } from './SkillShared';
import { agentFleetWorkspacePath, type AgentWorkspaceContext } from './workspaceRouting';

export function SleepStatus({ value }: { value: MemoryCenterView }) {
  return <div className="memory-night">
    <span className="memory-moon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="25" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 14a9 9 0 0 1-10-11 9.25 9.25 0 1 0 10 11Z" /><path d="M17 2v7M13.5 5.5h7M21 9v3M19.5 10.5h3" />
      </svg>
    </span>
    <div>
      <h2 className="text-base font-semibold text-slate-900">{t('睡眠整理')}</h2>
      <p className="mt-1 text-sm leading-6 text-slate-600">
        {value.sleepIdleMinutes === 0 ? t('自动整理已关闭，仍可在工作主题中手动生成快照。') :
          value.sleepIdleMinutes ? t('主题空闲 {count} 分钟后，平台整理新增事件，保留进展、待办和下一步。', { count: value.sleepIdleMinutes })
            : t('按主题整理新增事件，保留进展、待办和下一步。')}
      </p>
      <p className="mt-1 text-xs leading-5 text-slate-600">{t(value.serviceEnabled
        ? '默认按规则整理。仅为已允许使用平台模型的 Agent 发送工作摘要片段。'
        : '平台模型整理未启用。规则整理仍可用。')}</p>
    </div>
  </div>;
}

export function AgentMemories({ value, context }: { value: MemoryCenterView; context: AgentWorkspaceContext }) {
  const [chosen, setChosen] = useState<string>();
  const [day, setDay] = useState('');
  const project = value.projects.find(p => p.code === context.projectCode && p.status === 'active');
  const fleet = useQuery({
    queryKey: [...agentFleetKey(value.ownerCode), project?.code],
    queryFn: ({ signal }) => listRegisteredAgents(project?.code, signal),
    gcTime: 0, retry: false, refetchInterval: 30_000,
  });
  const agents = !fleet.isPaused && fleet.isSuccess ? fleet.data.filter(agent =>
    agent.owner_user_code === value.ownerCode && !agent.revoked_at && safeCode(agent.agent_code) &&
    (!project || (agent.shared_in_current_project && agent.shared_project_codes.includes(project.code)))) : [];
  const current = chosen ? agents.find(agent => agent.agent_code === chosen) : agents[0];
  const profile = useQuery({
    queryKey: [...agentFleetKey(value.ownerCode), 'runtime', current?.agent_code, project?.code],
    queryFn: current ? ({ signal }) => getAgentRuntime(current.agent_code, project?.code, signal) : skipToken,
    gcTime: 0, retry: false, enabled: !!current, refetchInterval: 30_000,
  });
  const runtime = profile.isSuccess && !profile.isPaused && profile.data.agent_code === current?.agent_code &&
    profile.data.project_code === (project?.code ?? null) && (!project || profile.data.project_bound) ? profile.data : undefined;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div role="group" aria-label={t('切换 Agent')} className="flex min-w-0 flex-wrap gap-2">
        {agents.map(agent => <button type="button" key={agent.agent_code} aria-pressed={agent === current}
          onClick={() => setChosen(agent.agent_code)}
          className="flex min-w-0 items-center gap-2 rounded-full border border-slate-200 bg-white py-1 pl-2 pr-4 text-sm font-medium text-slate-700 aria-pressed:border-indigo-300 aria-pressed:bg-indigo-50 aria-pressed:text-indigo-900">
          <img alt="" width="32" height="32" src={`/agent/companion-${portrait(agent)}.webp`} />
          <span className="truncate">{agent.display_name}</span>
        </button>)}
      </div>
      <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(context)}>{t('我的 Agent')} ↗</a>
    </div>
    <SkillError error={fleet.error || profile.error} />
    {fleet.isPending && <p role="status" className="ui-help">{t('正在读取 Agent 分身…')}</p>}
    {fleet.isSuccess && !agents.length && !fleet.isPaused && <p className="ui-surface p-6 text-sm text-slate-700">
      {t(project ? '还没有共享到这个项目的 Agent。可以从「我的 Agent」设置连接与共享。' : '创建一个 Agent 后，就能在这里回看它的工作经历。')}
    </p>}
    {(fleet.isError || fleet.isPaused || (current && !runtime && !profile.isPending)) && <button type="button"
      className="ui-button ui-button-secondary" onClick={() => { void fleet.refetch(); if (current) void profile.refetch(); }}>{t('重试')}</button>}
    {current && runtime && <AgentWorkHistory key={current.agent_code} agent={current} project={project} projects={value.projects}
      hasProject={!!project} modelEnabled={runtime.sleep_model_enabled} day={day} setDay={setDay} />}
    <SleepStatus value={value} />
  </div>;
}
