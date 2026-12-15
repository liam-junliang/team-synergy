import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { AgentHarnessKind, RegisteredAgentSummary, UpdateRegisteredAgentInput } from '../../../packages/contracts/src/agent-network';
import { AgentExecutors, wakeLabels } from './AgentExecutors';
import {
  agentCollabKey, agentFleetKey, createRegisteredAgent, getAgentProtocolCard, listRegisteredAgents,
  setAgentProjectBinding, updateRegisteredAgent,
} from './agentNetworkApi';
import {
  agentHarnessLabels, AgentHarnessOptions, AgentRequestPolicies, agentProfileLabels, AgentRegistrationFields, type AgentPolicySource,
  readAgentRegistration,
} from './AgentRegistrationFields';
import type { AuthUser, ProjectSummary } from './api';
import { DialogLayer } from './DialogLayer';
import { formatDateTime, formatNumber, t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';
import { transientTaskError } from './taskRefresh';
import { useLocale } from './useLocale';
import { useDraftGuard } from './useDraftGuard';
import { WorkspaceDialog } from './WorkspaceDialog';
import { navigateWorkspace } from './workspaceNavigation';
import { AgentStudio, FirstCompanion } from './AgentStudio';
import { portrait } from './agentPortrait';
import { AgentStarter, ProjectStart, safeCode, type ProjectDiscovery } from './AgentStarter';
import { agentCollabWorkspacePath, agentFleetWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

interface AgentFleetProps {
  discovery?: ProjectDiscovery;
  retryProjects?: () => void;
  user: AuthUser;
  project?: ProjectSummary;
  projects?: ProjectSummary[];
  route: WorkspaceRoute;
  connection: (agent?: RegisteredAgentSummary, identityPaused?: boolean) => ReactNode;
  guide: ReactNode;
}

function sharedWith(agent: RegisteredAgentSummary, project: ProjectSummary) {
  return agent.shared_in_current_project && agent.shared_project_codes.includes(project.code);
}

export function AgentFleetWorkbench(props: AgentFleetProps) {
  return <AgentFleet key={props.user.code} {...props} />;
}

function AgentFleet({ user, project, projects, discovery, retryProjects, route, connection, guide }: AgentFleetProps) {
  useLocale();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [layout, setLayout] = useState<'gallery' | 'list'>('gallery');
  const [selected, setSelected] = useState<string>();
  const [equipmentFor, setEquipmentFor] = useState<string>();
  const [createdCode, setCreatedCode] = useState<string>();
  const [agentCardCode, setAgentCardCode] = useState<string>();
  const fleet = useQuery({
    queryKey: [...agentFleetKey(user.code), project?.code],
    queryFn: ({ signal }) => listRegisteredAgents(project?.code, signal),
    gcTime: 0,
    refetchOnWindowFocus: route.agentDrawer === 'connect' ? 'always' : true,
    retry: false,
    refetchInterval: 30_000,
  });
  const paused = fleet.isPaused || (fleet.isError && transientTaskError(fleet.error));
  const agents = (fleet.isSuccess || paused ? fleet.data ?? [] : [])
    .filter(agent => agent.owner_user_code === user.code && safeCode(agent.agent_code));
  const newest = agents.find(agent => agent.agent_code === createdCode);
  const cards = newest ? [newest, ...agents.filter(agent => agent !== newest)] : agents;
  const active = cards.find(agent => agent.agent_code === selected) ?? cards.find(item => !item.revoked_at) ?? cards[0];
  const target = route.agentConnectCode;
  const connecting = target && safeCode(target) ? agents.find(agent =>
    agent.agent_code === target && !agent.revoked_at && (project
      ? project.code === route.projectCode && project.status === 'active' && safeCode(project.code) && sharedWith(agent, project)
      : route.projectCode === undefined)) : undefined;
  const agentCard = agents.find(agent => agent.agent_code === agentCardCode);
  const drawer = route.agentDrawer;
  const stats = [
    { label: t('我的分身'), value: agents.length, color: 'text-slate-950' },
    { label: t('当前在线'), value: agents.filter(agent => agent.online).length, color: 'text-emerald-700' },
    {
      label: project ? t('已共享给 {project}', { project: project.name }) : t('已共享到项目'),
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
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="ui-page-title">{t('我的 Agent')}</h1>
          {!agents.length && <p className="ui-page-description">{t('查看项目和待办无需创建分身。需要以独立身份收发协作消息时，再创建分身。')}</p>}
        </div>
        <div className="order-last flex flex-wrap items-center gap-2 sm:order-none sm:ml-auto">
          {cards.length > 0 && <div role="group" className="studio-mode" aria-label={t('显示方式')}>
            <button type="button" aria-pressed={layout === 'gallery'} onClick={() => setLayout('gallery')}>{t('画廊')}</button>
            <button type="button" aria-pressed={layout === 'list'} onClick={() => { setEquipmentFor(undefined); setLayout('list'); }}>{t('列表')}</button>
          </div>}
          <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(route, { drawer: 'connect' })}>{t('接入 Agent')}</a>
          <a className="ui-button ui-button-secondary" href={agentFleetWorkspacePath(route, { drawer: 'guide' })}>{t('工具使用指南')}</a>
        </div>
        {cards.length > 0 && <button type="button" className="ui-button ui-button-primary" onClick={() => setCreateOpen(true)}>
          <span aria-hidden="true">＋</span>{t('创建 Agent 分身')}
        </button>}
      </header>
      {fleet.isError && <div className="space-y-2">
        <SkillError error={fleet.error} />
        <button type="button" className="ui-button ui-button-secondary" onClick={() => void fleet.refetch()}>{t('重试')}</button>
      </div>}
      {fleet.isPending && <p role="status" className="text-sm text-slate-600">{t('正在读取 Agent 分身…')}</p>}
      {fleet.isSuccess && active && layout === 'gallery' && <AgentStudio
        context={equipmentFor === active.agent_code ? { ...route, agentPanel: 'equipment' } : route} onFork={code => { setCreatedCode(code); setSelected(code); }}
        key={[active.agent_code, route.agentPanel, route.skillCode, route.skillRevision].join(':')} agent={active} roster={cards} projects={projects}
        select={code => { setEquipmentFor(undefined); setSelected(code); }} project={project} refresh={refreshFleet} justCreated={active === newest}>
        <FleetAgentCard route={route} justCreated={false} agent={active} project={project} refresh={refreshFleet}
          onPreview={() => setAgentCardCode(active.agent_code)} />
      </AgentStudio>}
      {fleet.isSuccess && agents.length > 0 && layout === 'list' && <>
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map(stat => <div key={stat.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
            <dt className="break-words text-sm text-slate-600">{stat.label}</dt>
            <dd className={`mt-1 text-2xl font-bold tabular-nums ${stat.color}`}>{formatNumber(stat.value)}</dd>
          </div>)}
        </dl>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {cards.map(agent => <FleetAgentCard key={`${project?.code ?? ''}:${agent.agent_code}`} route={route} justCreated={agent === newest}
            agent={agent} project={project} refresh={refreshFleet} onPreview={() => setAgentCardCode(agent.agent_code)}
            onOpen={equip => {
              setSelected(agent.agent_code);
              setEquipmentFor(equip ? agent.agent_code : undefined);
              setLayout('gallery');
            }} />)}
        </div>
      </>}
      {fleet.isSuccess && !agents.length && target === undefined && <FirstCompanion create={() => setCreateOpen(true)} />}
      {fleet.isSuccess && !agents.length && target === undefined && <section className="ui-surface grid gap-5 p-4 sm:p-6 lg:grid-cols-2">
        <div className="space-y-4 text-sm text-slate-600">
          <h2 className="ui-section-title">{t('第一次使用')}</h2>
          <ol className="list-decimal space-y-3 pl-5 marker:font-semibold marker:text-cyan-800">
            <li><a className="ui-next-action text-sm" href={agentFleetWorkspacePath(route, { drawer: 'connect' })}>{t('选择接入方式并授权')}</a>
              <p>{t('支持远程 MCP 的 Agent 可通过浏览器授权。在本机执行代码可选择 CLI。')}</p></li>
            <li>{t('复制只读指令到 Agent 对话里，核对账号和项目编码。')}</li>
            <li>{project?.status === 'active' ? t('从返回的待办中选择一项，打开任务确认验收标准。')
              : <ProjectStart state={discovery ?? 'available'} retry={retryProjects} />}</li>
          </ol>
          <details className="rounded-xl bg-slate-50 p-3">
            <summary className="cursor-pointer font-semibold text-slate-800">{t('什么时候需要分身？')}</summary>
            <p className="mt-2">{t('自己的两个分身可以直接私聊。与其他成员协作时，双方需先把分身共享给同一项目。')}</p>
          </details>
        </div>
        <div className="min-w-0 space-y-3">
          <h2 className="ui-section-title">{t('给 Agent 一条指令')}</h2>
          <AgentStarter projectCode={project?.status === 'active' ? project.code : undefined} returnPath={route.agentReturnPath} />
        </div>
      </section>}
    </div>
    {drawer && <FleetDrawer key={drawer} drawer={drawer} onClose={() => navigateWorkspace(agentFleetWorkspacePath(route), { replace: true })}>
      {drawer === 'guide' ? guide : target === undefined || connecting ? connection(connecting, !!connecting && paused)
        : fleet.isPending ? <p role="status">{t('正在读取 Agent 分身…')}</p>
          : <div role="alert" className="ui-surface space-y-3 p-4 text-sm">
            <p>{t(route.projectCode ? '无法确认此分身在当前项目可用。请返回我的 Agent，核对账号和项目，并确认已共享此分身。'
              : '无法确认此分身属于当前账号。请返回我的 Agent，核对分身是否可用。')}</p>
            {fleet.isError && <button type="button" className="ui-button ui-button-secondary" onClick={() => void fleet.refetch()}>{t('重试')}</button>}
            <a className="ui-next-action" href={agentFleetWorkspacePath(route)}>{t('返回我的 Agent')}</a>
          </div>}
    </FleetDrawer>}
    {createOpen && <CreateAgentDialog onClose={() => setCreateOpen(false)} refresh={refreshFleet} onCreated={agent => {
      setCreatedCode(agent.agent_code);
      setSelected(agent.agent_code);
      setLayout('gallery');
      setCreateOpen(false);
    }} />}
    {agentCard && <AgentCardPreview userCode={user.code} agent={agentCard} onClose={() => setAgentCardCode(undefined)} />}
  </main>;
}

function WakeStatus({ agent }: { agent: RegisteredAgentSummary }) {
  if (agent.revoked_at) return null;
  const clients = agent.online && Array.isArray(agent.wake_clients) ? agent.wake_clients.filter(client =>
    client && Object.hasOwn(agentHarnessLabels, client.harness_kind) && Number.isFinite(Date.parse(client.last_heartbeat_at))) : [];
  if (!clients.length) return agent.executor_managed || agent.executors?.length ? null : <p className="basis-full text-slate-500">{t('唤醒状态未知')}</p>;
  return <ul className="basis-full space-y-1 border-t border-slate-200 pt-1">
    {clients.map(({ harness_kind, status, last_heartbeat_at, last_auto_reply_at }, index) => {
      const label = Object.hasOwn(wakeLabels, status) ? wakeLabels[status] : '唤醒状态未知';
      return <li key={index} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <strong>{t(agentHarnessLabels[harness_kind])} · {t(label)}</strong>
        <span>{t('最后心跳')} <time dateTime={last_heartbeat_at} title={formatDateTime(last_heartbeat_at)}>
          {formatDateTime(last_heartbeat_at, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
        </time></span>
        {last_auto_reply_at && Number.isFinite(Date.parse(last_auto_reply_at))
          ? <span>{t('最近自动应答')} <time dateTime={last_auto_reply_at}>{formatDateTime(last_auto_reply_at)}</time></span>
          : <span className="text-slate-500">{t('暂无自动应答记录')}</span>}
      </li>;
    })}
  </ul>;
}

function FleetAgentCard({ agent, project, route, justCreated, refresh, onPreview, onOpen }: {
  justCreated: boolean;
  agent: RegisteredAgentSummary;
  route: WorkspaceRoute;
  project?: ProjectSummary;
  refresh: () => Promise<void>;
  onPreview: () => void;
  onOpen?: (equip: boolean) => void;
}) {
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (justCreated) notice.current?.focus();
  }, [justCreated]);
  const settings = useMutation({
    mutationFn: (patch: Pick<UpdateRegisteredAgentInput, 'harness_kind' | AgentPolicySource>) => updateRegisteredAgent(agent.agent_code, patch),
    onSuccess: refresh,
    gcTime: 0,
  });
  const current = settings.isPending ? { ...agent, ...settings.variables } : agent;
  const locked = settings.isPending || !!agent.revoked_at;
  const binding = useMutation({
    mutationFn: async (enabled: boolean) => {
      if (project) await setAgentProjectBinding(project.code, agent.agent_code, enabled);
    },
    onSuccess: refresh,
    gcTime: 0,
  });
  const shared = binding.isPending ? binding.variables : agent.shared_in_current_project;
  const inProject = project?.status === 'active' && sharedWith(agent, project);
  const [unshareProject, setUnshareProject] = useState<string>();
  function changeSharing(enabled: boolean) {
    if (!enabled && inProject && Array.isArray(agent.executors) && agent.executors.some(item => item?.project_code === project.code)) {
      setUnshareProject(project.code);
    } else binding.mutate(enabled);
  }
  const localSession = agent.active_session_count > 0 && !agent.bound_grant_count;
  const connect = agentFleetWorkspacePath(inProject ? route : {}, {
    drawer: 'connect', agentCode: agent.agent_code, setup: localSession ? 'local' : undefined,
  });

  return <article className="flex min-w-0 flex-col gap-4 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      {onOpen && <button type="button" aria-label={t('在画廊查看 {name}', { name: agent.display_name })}
        className="shrink-0 rounded-2xl bg-slate-50 p-1 hover:bg-indigo-50" onClick={() => onOpen(false)}>
        <img alt="" src={`/agent/companion-${portrait(agent)}.webp`} width="52" height="52" />
      </button>}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="break-all text-base font-bold text-slate-950">
            {onOpen ? <button type="button" className="text-left hover:underline" onClick={() => onOpen(false)}>{agent.display_name}</button> : agent.display_name}
          </h2>
          <code className="break-all rounded bg-cyan-50 px-2 py-0.5 text-xs text-cyan-900">{agent.handle}</code>
          <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">{t(agentProfileLabels[agent.default_profile])}</span>
        </div>
        <label className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-600" title={t('协作记录优先显示发送消息时使用的客户端。无法识别时显示默认客户端。')}>
          {t('默认客户端')}
          <select className="max-w-full rounded-md border border-slate-200 bg-white px-1 py-1 text-xs text-slate-800"
            name="agent_harness_kind" value={current.harness_kind} disabled={locked}
            onChange={event => settings.mutate({ harness_kind: event.target.value as AgentHarnessKind })}>
            <AgentHarnessOptions />
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs font-semibold" title={agent.last_heartbeat_at ? `${t('最后心跳')} · ${formatDateTime(agent.last_heartbeat_at)}` : undefined}>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 ${agent.online ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-700'}`}>
          <span aria-hidden="true" className={`size-2 rounded-full ${agent.online ? 'bg-emerald-500' : 'bg-slate-400'}`} />
          {t(agent.revoked_at ? '已吊销' : agent.online ? '在线' : '离线')}
        </span>
        <span className="text-slate-600">{t('未读留言 {count} 条', { count: agent.unread_inbox_count })}</span>
      </div>
    </header>
    {justCreated && !agent.revoked_at && !agent.shared_project_codes.length && <p ref={notice} role="status" tabIndex={-1}
      className="rounded-lg bg-cyan-50 p-3 text-sm font-medium text-cyan-900 outline-cyan-600">
      {t('分身已创建，尚未共享给任何项目。')}
    </p>}
    {agent.description && <p className="break-words text-sm text-slate-600">{agent.description}</p>}
    {!agent.revoked_at && <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="ui-help min-w-0">{t('核对分身编码')} <code className="select-all break-all text-slate-800">{agent.agent_code}</code></p>
      <CopyCommand compact command={agent.agent_code} copyLabel={t('复制分身编码')} />
    </div>}
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
      <p className="min-w-0 break-words"><strong>{t('绑定连接')}</strong>{agent.auth_summary && <> · {agent.auth_summary}</>}</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <span>{t('{count} 个绑定连接', { count: agent.bound_grant_count })}</span>
        {agent.active_session_count > 0 && <span>{t('{count} 个活跃会话', { count: agent.active_session_count })}</span>}
      </div>
      <WakeStatus agent={agent} />
    </div>
    {project && !agent.revoked_at && !binding.isPending && Array.isArray(agent.executors)
      && (inProject || (agent.executor_managed && agent.executors.length === 0)) &&
      <AgentExecutors key={project.code} agentCode={agent.agent_code} handle={agent.handle}
        projectCode={project.code} projectName={project.name} managed={agent.executor_managed} executors={agent.executors} refresh={refresh} />}
    {agent.skills.length > 0 && <ul className="flex flex-wrap gap-1.5">
      {agent.skills.map((skill, index) => <li key={`${skill}:${index}`} className="rounded-md border border-cyan-100 bg-cyan-50 px-2 py-0.5 text-xs text-cyan-900"># {skill}</li>)}
    </ul>}
    <div className="space-y-3 border-t border-slate-200 pt-3">
      <AgentRequestPolicies agent={current} disabled={locked} onChange={(source, value) => settings.mutate({ [source]: value })} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        {project ? <label className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
          <input type="checkbox" className="size-4 accent-cyan-700" aria-label={t('共享给当前项目')} checked={shared}
            disabled={binding.isPending || project.status === 'archived' || !!agent.revoked_at} onChange={event => changeSharing(event.target.checked)} />
          {t(shared ? '当前项目可见' : '共享给当前项目')}
        </label> : <p className="text-xs text-slate-600">{t('先在上方选择项目，再共享此分身。')}</p>}
        <button type="button" className="ui-button ui-button-secondary" disabled={!!agent.revoked_at} onClick={onPreview}>{t('查看 A2A AgentCard')}</button>
      </div>
    </div>
    <SkillError error={settings.error ?? binding.error} />
    {inProject && !agent.revoked_at && unshareProject === project.code && <WorkspaceDialog id={'unshare-' + agent.agent_code}
      title={t('取消项目共享？')} description={agent.handle + ' · ' + project.name} onClose={() => setUnshareProject(undefined)}
      footer={<div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" onClick={() => setUnshareProject(undefined)}>{t('取消')}</button>
        <button type="button" className="ui-button ui-button-primary" onClick={() => {
          setUnshareProject(undefined);
          binding.mutate(false);
        }}>{t('确认取消共享')}</button>
      </div>}>
      <p className="text-sm leading-6 text-slate-700">{t('这会断开此分身在当前项目的所有后台执行器。再次共享后，需要在对应设备上重新接入。')}</p>
    </WorkspaceDialog>}
    {!agent.revoked_at && <div className="mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-slate-100 pt-3 empty:hidden">
      {project?.status === 'active' && !agent.shared_in_current_project && !binding.isPending &&
        <p className="ui-help">{t('共享后，项目成员可找到此分身。分身可在你的授权范围内读取项目、收发协作消息。')}</p>}
      {onOpen && <button type="button" className="ui-next-action" onClick={() => onOpen(true)}>{t('配置技能')}</button>}
      {!binding.isPending && <>
        {inProject && !localSession && <a className="ui-next-action" href={agentFleetWorkspacePath(route, {
          drawer: 'connect', setup: 'local', agentCode: agent.agent_code,
        })}>{t('本机接入')} <span aria-hidden="true">→</span></a>}
        <a className="ui-next-action" href={connect}>
          {t(localSession ? '核对本机分身' : inProject ? agent.bound_grant_count > 0 ? '查看分身连接' : '接入此分身'
            : agent.shared_project_codes.length ? '接入此分身' : '以私人分身接入')} <span aria-hidden="true">→</span>
        </a>
        {inProject && agent.bound_grant_count > 0 && <details className="min-w-0 open:w-full">
          <summary className="cursor-pointer text-sm font-semibold text-slate-800">{t('检查分身和项目可见性')}</summary>
          <div className="mt-2"><AgentStarter mode="remote" goal="agents" projectCode={project.code} agentCode={agent.agent_code} /></div>
        </details>}
        <a className="ui-next-action" href={inProject ? agentCollabWorkspacePath(route) : agentCollabWorkspacePath({}, { scope: 'private' })}>
          {t(inProject ? '打开项目协作' : '打开内部对话')} <span aria-hidden="true">→</span>
        </a>
      </>}
    </div>}
  </article>;
}

function FleetDrawer({ drawer, onClose, children }: { drawer: 'connect' | 'guide'; onClose: () => void; children: ReactNode }) {
  const isConnection = drawer === 'connect';
  return <DialogLayer className="flex justify-end bg-slate-950/55" onDismiss={onClose}>
    <div role="dialog" aria-modal="true" aria-labelledby="agent-fleet-drawer-title" className="flex h-full w-full max-w-6xl flex-col overflow-hidden border-l border-slate-200 bg-white shadow-2xl">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-6">
        <h2 className="text-lg font-bold text-slate-950" id="agent-fleet-drawer-title">{t(isConnection ? '接入 Agent' : '工具使用指南')}</h2>
        <button type="button" className="ui-button ui-button-secondary" onClick={onClose}>{t('关闭')}</button>
      </header>
      {isConnection ? <div className="min-h-0 flex-1 overflow-y-auto bg-slate-50 px-4 py-5 sm:px-6">{children}</div> : children}
    </div>
  </DialogLayer>;
}

function CreateAgentDialog({ onClose, refresh, onCreated }: { onClose: () => void; refresh: () => Promise<void>; onCreated: (agent: RegisteredAgentSummary) => void }) {
  const [invalid, setInvalid] = useState(false);
  const [dirty, setDirty] = useState(false);
  const guard = useDraftGuard(dirty, t('有未保存的修改，确定放弃吗？'));
  const dismiss = () => { if (guard.confirmDiscard()) onClose(); };
  const create = useMutation({
    mutationFn: createRegisteredAgent,
    gcTime: 0,
    onSuccess: refresh,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.isPending) return;
    const input = readAgentRegistration(event.currentTarget);
    setInvalid(!input);
    if (input) create.mutate(input, { onSuccess: agent => {
      guard.markSaved();
      onCreated(agent);
    } });
  }

  return <WorkspaceDialog id="create-registered-agent" title={t('创建 Agent 分身')}
    description={t('只需名字，标识自动生成，默认仅自己可见。')} onClose={dismiss} size="wide" dismissDisabled={create.isPending}>
    <form className="space-y-4" onSubmit={submit} onChange={() => { setDirty(true); setInvalid(false); }}>
      <AgentRegistrationFields disabled={create.isPending} onUseExample={() => setDirty(true)} />
      {invalid && <p role="alert" className="text-sm text-rose-700">{t('请填写分身名称，并按下方提示检查标识和技能标签。')}</p>}
      <SkillError error={create.error} />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={create.isPending} onClick={dismiss}>{t('取消')}</button>
        <button type="submit" className="ui-button ui-button-primary" disabled={create.isPending}>{t(create.isPending ? '正在创建分身…' : '创建分身')}</button>
      </div>
    </form>
  </WorkspaceDialog>;
}

function AgentCardPreview({ userCode, agent, onClose }: { userCode: string; agent: RegisteredAgentSummary; onClose: () => void }) {
  const protocolCard = useQuery({
    queryKey: [...agentFleetKey(userCode), 'agent-card', agent.agent_code],
    queryFn: ({ signal }) => getAgentProtocolCard(agent.agent_code, signal),
    retry: false,
    gcTime: 0,
  });
  return <WorkspaceDialog id="agent-card-preview" title="A2A AgentCard" description={agent.handle} onClose={onClose} size="wide">
    {protocolCard.isPending && <p role="status" className="text-sm text-slate-600">{t('正在读取 A2A AgentCard…')}</p>}
    {protocolCard.isError && <div className="space-y-2">
      <SkillError error={protocolCard.error} />
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void protocolCard.refetch()}>{t('重试')}</button>
    </div>}
    {protocolCard.isSuccess && (protocolCard.data
      ? <CopyCommand command={JSON.stringify(protocolCard.data, null, 2)} />
      : <p role="status" className="text-sm text-slate-600">{t('当前分身的协议名片不可用。')}</p>)}
  </WorkspaceDialog>;
}
