import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import type { AgentInboundPolicy, CreateRegisteredAgentInput, RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import {
  agentCollabKey, agentFleetKey, createRegisteredAgent, listRegisteredAgents,
  setAgentProjectBinding, updateRegisteredAgent,
} from './agentNetworkApi';
import {
  agentFieldClass, agentHarnessLabels, AgentInboundPolicyOptions, agentProfileLabels, AgentRegistrationFields,
  readAgentRegistration,
} from './AgentRegistrationFields';
import type { AuthUser, ProjectSummary } from './api';
import { DialogLayer } from './DialogLayer';
import { formatDateTime, formatNumber, t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';
import { useLocale } from './useLocale';
import { WorkspaceDialog } from './WorkspaceDialog';
import { navigateWorkspace } from './workspaceNavigation';
import { agentFleetWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

interface AgentFleetProps {
  user: AuthUser;
  project?: ProjectSummary;
  route: WorkspaceRoute;
  connection: ReactNode;
  guide: ReactNode;
}

export function AgentFleetWorkbench(props: AgentFleetProps) {
  return <AgentFleet key={props.user.code} {...props} />;
}

function AgentFleet({ user, project, route, connection, guide }: AgentFleetProps) {
  useLocale();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [agentCardCode, setAgentCardCode] = useState<string>();
  const fleet = useQuery({
    queryKey: [...agentFleetKey(user.code), project?.code],
    queryFn: ({ signal }) => listRegisteredAgents(project?.code, signal),
    gcTime: 0,
    refetchInterval: 30_000,
  });
  const agents = fleet.data ?? [];
  const agentCard = agents.find(agent => agent.agent_code === agentCardCode);
  const drawer = route.agentDrawer;
  const stats = [
    { label: t('账号下注册分身'), value: agents.length, color: 'text-slate-950' },
    { label: t('当前心跳在线'), value: agents.filter(agent => agent.online).length, color: 'text-emerald-700' },
    {
      label: project ? t('已投放至 {project}', { project: project.name }) : t('已投放至项目'),
      value: agents.filter(agent => project ? agent.shared_in_current_project : agent.shared_project_codes.length > 0).length,
      color: 'text-cyan-800',
    },
    { label: t('收件箱未读留言'), value: agents.reduce((total, agent) => total + agent.unread_inbox_count, 0), color: 'text-amber-700' },
  ];

  async function refreshFleet() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: agentFleetKey(user.code) }),
      queryClient.invalidateQueries({ queryKey: agentCollabKey(user.code) }),
    ]);
  }

  return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50">
    <div className="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-950">{t('我的 Agent')}</h1>
          <p className="mt-1 text-sm text-slate-600">{t('管理账号下的 Agent 分身、连接和项目投放。')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(route, { drawer: 'guide' })}>{t('📖 接入指南与 30s 速查')}</a>
          <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(route, { drawer: 'connect' })}>{t('🔌 连接与 CLI 配置')}</a>
          <button type="button" className="ui-button ui-button-primary" onClick={() => setCreateOpen(true)}>{t('+ 新建 / 绑定 Agent 分身')}</button>
        </div>
      </header>
      {fleet.isError && <div className="space-y-2">
        <SkillError error={fleet.error} />
        <button type="button" className="ui-button ui-button-secondary" onClick={() => void fleet.refetch()}>{t('重试')}</button>
      </div>}
      {fleet.isPending && <p role="status" className="text-sm text-slate-600">{t('正在读取 Agent 分身…')}</p>}
      {fleet.data && <>
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map(stat => <div key={stat.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
            <dt className="break-words text-sm text-slate-600">{stat.label}</dt>
            <dd className={`mt-1 text-2xl font-bold tabular-nums ${stat.color}`}>{formatNumber(stat.value)}</dd>
          </div>)}
        </dl>
        {agents.length > 0
          ? <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            {agents.map(agent => <FleetAgentCard key={`${project?.code ?? ''}:${agent.agent_code}`}
              agent={agent} project={project} refresh={refreshFleet} onPreview={() => setAgentCardCode(agent.agent_code)} />)}
          </div>
          : <p className="rounded-xl border border-dashed border-slate-300 bg-white p-5 text-sm text-slate-600">{t('还没有注册 Agent 分身。')}</p>}
      </>}
    </div>
    {drawer && <FleetDrawer key={drawer} drawer={drawer} onClose={() => navigateWorkspace(agentFleetWorkspacePath(route), { replace: true })}>
      {drawer === 'connect' ? connection : guide}
    </FleetDrawer>}
    {createOpen && <CreateAgentDialog onClose={() => setCreateOpen(false)} refresh={refreshFleet} onCreated={() => {
      setCreateOpen(false);
      navigateWorkspace(agentFleetWorkspacePath(route, { drawer: 'connect' }));
    }} />}
    {agentCard && <AgentCardPreview userCode={user.code} agent={agentCard} onClose={() => setAgentCardCode(undefined)} />}
  </main>;
}

function FleetAgentCard({ agent, project, refresh, onPreview }: {
  agent: RegisteredAgentSummary;
  project?: ProjectSummary;
  refresh: () => Promise<void>;
  onPreview: () => void;
}) {
  const policy = useMutation({
    mutationFn: (inboundPolicy: AgentInboundPolicy) => updateRegisteredAgent(agent.agent_code, { inbound_policy: inboundPolicy }),
    onSuccess: refresh,
    gcTime: 0,
  });
  const binding = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (project) await setAgentProjectBinding(project.code, agent.agent_code, enabled);
    },
    onSuccess: refresh,
    gcTime: 0,
  });
  const shared = binding.isPending ? binding.variables : agent.shared_in_current_project;

  return <article className="min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="break-all font-bold text-slate-950">{agent.display_name}</h2>
          <code className="break-all rounded bg-cyan-50 px-2 py-0.5 text-xs text-cyan-900">{agent.handle}</code>
          <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">{t(agentProfileLabels[agent.default_profile])}</span>
        </div>
        <p className="mt-1 text-xs text-slate-600">{t('宿主驱动')} · {t(agentHarnessLabels[agent.harness_kind])}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs font-semibold" title={agent.last_heartbeat_at ? `${t('最后心跳')} · ${formatDateTime(agent.last_heartbeat_at)}` : undefined}>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 ${agent.online ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}>
          <span aria-hidden="true" className={`size-2 rounded-full ${agent.online ? 'bg-emerald-500' : 'bg-slate-400'}`} />
          {t(agent.revoked_at ? '已吊销' : agent.online ? '在线' : '离线')}
        </span>
        <span className="text-slate-600">{t('未读留言 {count} 条', { count: agent.unread_inbox_count })}</span>
      </div>
    </header>
    {agent.description && <p className="break-words text-sm text-slate-600">{agent.description}</p>}
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
      <p className="min-w-0 break-words"><strong>{t('绑定连接')}</strong>{agent.auth_summary && <> · {agent.auth_summary}</>}</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <span>{t('{count} 个绑定连接', { count: agent.bound_grant_count })}</span>
        {agent.active_session_count > 0 && <span>{t('{count} 个活跃会话', { count: agent.active_session_count })}</span>}
      </div>
    </div>
    {agent.skills.length > 0 && <ul className="flex flex-wrap gap-1.5">
      {agent.skills.map((skill, index) => <li key={`${skill}:${index}`} className="rounded-md border border-cyan-100 bg-cyan-50 px-2 py-0.5 text-xs text-cyan-900"># {skill}</li>)}
    </ul>}
    <div className="flex flex-wrap items-end justify-between gap-3 border-t border-slate-200 pt-3">
      <label className="min-w-48 flex-1 text-sm font-medium text-slate-700">
        {t('防打扰接单策略')}
        <select className={agentFieldClass} value={policy.isPending ? policy.variables : agent.inbound_policy}
          disabled={policy.isPending || !!agent.revoked_at} onChange={event => policy.mutate(event.target.value as AgentInboundPolicy)}>
          <AgentInboundPolicyOptions />
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {project ? <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
          <input type="checkbox" className="size-4 accent-cyan-700" aria-label={t('投放到当前项目')} checked={shared}
            disabled={binding.isPending || project.status === 'archived' || !!agent.revoked_at} onChange={event => binding.mutate(event.target.checked)} />
          {t(shared ? '当前项目可见' : '投放到当前项目')}
        </label> : <p className="text-xs text-slate-600">{t('选择项目后可投放分身。')}</p>}
        <button type="button" className="ui-button ui-button-secondary" onClick={onPreview}>{t('查看 A2A AgentCard')}</button>
      </div>
    </div>
    <SkillError error={policy.error ?? binding.error} />
  </article>;
}

function FleetDrawer({ drawer, onClose, children }: { drawer: 'connect' | 'guide'; onClose: () => void; children: ReactNode }) {
  const isConnection = drawer === 'connect';
  return <DialogLayer className="flex justify-end bg-slate-950/55" onDismiss={onClose}>
    <div role="dialog" aria-modal="true" aria-labelledby="agent-fleet-drawer-title" className="flex h-full w-full max-w-6xl flex-col overflow-hidden border-l border-slate-200 bg-white shadow-2xl">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-6">
        <h2 className="text-lg font-bold text-slate-950" id="agent-fleet-drawer-title">{t(isConnection ? '🔌 连接与 CLI 配置' : '📖 接入指南与 30s 速查')}</h2>
        <button type="button" className="ui-button ui-button-secondary" onClick={onClose}>{t('关闭')}</button>
      </header>
      {isConnection ? <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50 px-4 py-5 sm:px-6">{children}</div> : children}
    </div>
  </DialogLayer>;
}

function CreateAgentDialog({ onClose, refresh, onCreated }: { onClose: () => void; refresh: () => Promise<void>; onCreated: () => void }) {
  const [invalid, setInvalid] = useState(false);
  const create = useMutation({
    mutationFn: async (input: CreateRegisteredAgentInput) => {
      await createRegisteredAgent(input);
    },
    gcTime: 0,
    onSuccess: refresh,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending) return;
    const input = readAgentRegistration(event.currentTarget);
    setInvalid(!input);
    if (input) create.mutate(input, { onSuccess: onCreated });
  }

  return <WorkspaceDialog id="create-registered-agent" title={t('创建 Agent 分身')}
    description={t('创建后，在宿主发起 OAuth 连接，选择此分身完成绑定。')} onClose={onClose} size="wide" dismissDisabled={create.isPending}>
    <form className="space-y-4" onSubmit={submit}>
      <AgentRegistrationFields disabled={create.isPending} />
      {invalid && <p role="alert" className="text-sm text-rose-700">{t('请核对分身名称、句柄和技能标签。句柄和标签仅支持字母、数字及指定符号。')}</p>}
      <SkillError error={create.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={create.isPending} onClick={onClose}>{t('取消')}</button>
        <button type="submit" className="ui-button ui-button-primary" disabled={create.isPending}>{t(create.isPending ? '正在创建分身…' : '创建分身名片')}</button>
      </div>
    </form>
  </WorkspaceDialog>;
}

async function readProtocolCard(agentCode: string, signal: AbortSignal): Promise<object | null> {
  const response = await fetch(`/api/a2a/agents/${encodeURIComponent(agentCode)}/agent-card.json`, {
    signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error', headers: { Accept: 'application/json' },
  });
  if (response.status === 403 || response.status === 404) return null;
  if (!response.ok) throw new Error('无法读取 A2A AgentCard。');
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('无法读取 A2A AgentCard。');
  return data;
}

function AgentCardPreview({ userCode, agent, onClose }: { userCode: string; agent: RegisteredAgentSummary; onClose: () => void }) {
  const protocolCard = useQuery({
    queryKey: [...agentFleetKey(userCode), 'agent-card', agent.agent_code],
    queryFn: ({ signal }) => readProtocolCard(agent.agent_code, signal),
    retry: false,
    gcTime: 0,
  });
  const registrationCard = {
    name: agent.display_name,
    handle: agent.handle,
    description: agent.description,
    ownerPrincipal: { account: agent.owner_account, displayName: agent.owner_display_name },
    defaultProfile: agent.default_profile,
    inboundPolicy: agent.inbound_policy,
    skills: agent.skills.map(skill => ({ id: skill, name: skill })),
  };
  const description = protocolCard.data === null ? t('根据 {handle} 的注册资料生成。', { handle: agent.handle }) : agent.handle;
  return <WorkspaceDialog id="agent-card-preview" title="A2A AgentCard" description={description} onClose={onClose} size="wide">
    {protocolCard.isPending && <p role="status" className="text-sm text-slate-600">{t('正在读取 A2A AgentCard…')}</p>}
    {protocolCard.isError && <div className="space-y-2">
      <SkillError error={protocolCard.error} />
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void protocolCard.refetch()}>{t('重试')}</button>
    </div>}
    {protocolCard.isSuccess && <CopyCommand command={JSON.stringify(protocolCard.data ?? registrationCard, null, 2)} />}
  </WorkspaceDialog>;
}
