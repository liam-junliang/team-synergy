import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type {
  AgentCollaborationOptions, AgentCollaborationSummary, CreateAgentCollaboration,
} from '../../../packages/contracts/src/agent-collaboration';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { agentSessionKey, listAgentSessions, startAgentSession } from './agentNetworkApi';
import { agentLabel, agentName, availableMember, optionsQuery, sessionAttempt } from './agentSessionActions';
import { AgentSessionDetail, SessionPortrait } from './AgentSessionDetail';
import { agentFieldClass } from './AgentRegistrationFields';
import type { AuthUser, ProjectSummary } from './api';
import { userFacingError } from './apiError';
import { formatDateTime, t } from './i18n';
import { ProjectSwitcher } from './ProjectSwitcher';
import { useDraftGuard } from './useDraftGuard';
import { useLocale } from './useLocale';
import { navigateWorkspace } from './workspaceNavigation';
import { agentCollabWorkspacePath, agentFleetWorkspacePath, agentSessionWorkspacePath, taskWorkspacePath, type WorkspaceRoute } from './workspaceRouting';
import './agentSessions.css';

interface SessionProps {
  user: AuthUser;
  project: ProjectSummary;
  route: WorkspaceRoute;
}

export function AgentSessions({ user, project, route }: Omit<SessionProps, 'project'> & { project?: ProjectSummary }) {
  useLocale();
  const active = project?.status === 'active' && project.code === route.projectCode && isPublicCode(project.code) && !!user.code;
  const invalid = route.invalidAgentSession || [route.taskCode, route.agentSessionCode, route.sessionInitiatorCode]
    .some(code => code !== undefined && !isPublicCode(code));
  const nested = route.agentSessionCode || route.createAgentSession;
  return <main className="collab-workbench" key={route.agentSessionCode ?? (route.createAgentSession ? 'new' : 'list')}>
    <div className="mx-auto w-full max-w-6xl space-y-4 px-4 py-4 sm:space-y-5 sm:px-6 sm:py-6">
      <nav className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-slate-500" aria-label={t('会话导航')}>
        <a className="hover:underline" href={agentCollabWorkspacePath(route, { taskCode: route.taskCode })}>← {t('协作记录')}</a>
        {nested && <><span aria-hidden="true">/</span><a className="hover:underline" href={agentSessionWorkspacePath(route, { taskCode: route.taskCode })}>{t('工作会话')}</a></>}
        {active && <span className="min-w-0 truncate border-l border-slate-300 pl-2" title={project.name}>{project.name}</span>}
      </nav>
      {invalid ? <section role="alert" className="ui-surface space-y-3 p-6">
        <p>{t('工作会话链接无效，请从列表重新选择。')}</p>
        <a className="ui-next-action" href={agentSessionWorkspacePath(route)}>{t('返回会话列表')}</a>
      </section> : !active ? <section className="ui-surface space-y-3 p-6">
        <h1 className="ui-page-title">{t('工作会话')}</h1>
        <p className="text-sm text-slate-600">{t('请选择可访问的项目，再查看分工与答疑。')}</p>
        <ProjectSwitcher inline route={route} />
      </section> : route.agentSessionCode
        ? <AgentSessionDetail route={route} user={user} project={project} code={route.agentSessionCode} />
        : <SessionDirectory key={JSON.stringify([route.taskCode, route.sessionInitiatorCode])} route={route} user={user} project={project} />}
    </div>
  </main>;
}

function SessionDirectory({ user, project, route }: SessionProps) {
  const options = useQuery(optionsQuery(user.code, project.code));
  const [includeUnlinked, setIncludeUnlinked] = useState(false);
  const taskFilter = includeUnlinked ? undefined : route.taskCode;
  const list = useQuery({
    queryKey: [...agentSessionKey(user.code, project.code), 'list', taskFilter],
    queryFn: ({ signal }) => listAgentSessions(project.code, taskFilter, signal),
    enabled: !route.createAgentSession, gcTime: 0, retry: false, refetchInterval: 30_000,
  });
  const filter = route.agentSessionFilter ?? 'all';
  const items = list.isSuccess ? list.data.filter(item => item.project_code === project.code) : [];
  const pendingSessions = items.filter(item => item.pending_count > 0).length;
  const results = items.filter(item => filter === 'all' || (filter === 'pending' ? item.pending_count > 0 : item.status === filter));
  const task = options.isSuccess ? options.data.tasks.find(item => item.task_code === route.taskCode) : undefined;
  if (route.taskCode && options.isSuccess && !task) return <section className="ui-surface space-y-3 p-5">
    <p role="alert">{t('该任务在本项目中不可用，请核对任务和项目。')}</p>
    <a className="ui-next-action" href={agentSessionWorkspacePath(route)}>{t('查看项目全部会话')} →</a>
  </section>;
  const canStart = options.isSuccess && !options.isPaused && options.data.can_start;
  const error = options.error || (!route.createAgentSession && list.error);
  return <>
    <header className="collab-head">
      <div className="collab-heading"><h1>{t(route.createAgentSession ? '发起工作会话' : '工作会话')}</h1></div>
      {!route.createAgentSession && canStart && <a className="collab-cta" href={agentSessionWorkspacePath(route, { create: true, taskCode: task?.can_offer ? task.task_code : undefined })}>
        <span aria-hidden="true">＋</span>{t('发起工作会话')}
      </a>}
    </header>
    {route.taskCode && <div className="flex flex-wrap items-center gap-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
      <a className="hover:underline" href={taskWorkspacePath(project.code, route.taskCode)}>{t('当前任务')} · {task?.title ?? route.taskCode} ↗</a>
      {!route.createAgentSession && <div className="ws-row ml-auto text-xs font-semibold">
        {task?.can_offer && <button type="button" onClick={() => setIncludeUnlinked(!includeUnlinked)}>
          {t(includeUnlinked ? '只看关联会话' : '从全部会话选择')}
        </button>}
        <a href={agentSessionWorkspacePath(route)}>{t('清除筛选')} ×</a>
      </div>}
    </div>}
    {error && <div className="flex flex-wrap items-center gap-3 text-sm text-rose-800" role="alert">
      {userFacingError(error)}
      <button type="button" className="ui-button ui-button-secondary" onClick={() => {
        if (options.isError) void options.refetch();
        if (list.isError) void list.refetch();
      }}>{t('重试')}</button>
    </div>}
    {options.isPaused || list.isPaused ? <p role="status">{t('网络连接已暂停，恢复后自动刷新。')}</p> :
      (route.createAgentSession ? options.isLoading : list.isLoading) && <p role="status">{t('正在读取工作会话…')}</p>}
    {options.isSuccess && !options.isPaused && !canStart && <p className="ui-surface p-4 text-sm text-slate-600">
      {t('发起会话需要项目写权限和已共享的分身。')} <a className="ui-next-action" href={agentFleetWorkspacePath(route)}>{t('我的 Agent')} →</a>
    </p>}
    {route.createAgentSession ? canStart && <StartSession user={user} route={route} project={project} options={options.data} />
      : list.isSuccess && (items.length ? <>
        <div className="ws-filters" role="group" aria-label={t('筛选工作会话')}>
          {([['all', '全部'], ['pending', '待我处理'], ['active', '进行中'], ['closed', '已结束']] as const).map(([key, label]) =>
            <a key={key} aria-current={filter === key ? 'page' : undefined}
              href={agentSessionWorkspacePath(route, { taskCode: route.taskCode, filter: key === 'all' ? undefined : key })}>{t(label)}
              {key === 'pending' && pendingSessions > 0 && <b>{t('{count} 场', { count: pendingSessions })}</b>}
            </a>)}
          <button type="button" className="ml-auto" disabled={list.isFetching} onClick={() => void list.refetch()}>↻ {t('刷新')}</button>
        </div>
        {!results.length && <p className="ui-surface p-6 text-sm text-slate-600">{t('当前筛选下没有工作会话。')}</p>}
        <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {results.map(item => <li key={item.collaboration_code} className="min-w-0"><SessionCard user={user} route={route} item={item} /></li>)}
        </ul>
      </> : <section className="ws-empty">
        <div aria-hidden="true" className="flex items-end justify-center -space-x-2">
          {[6, 0, 7].map((index, i) => <img key={index} width={i === 1 ? 96 : 72} alt="" src={'/agent/companion-' + index + '.webp'} />)}
        </div>
        <h2 className="text-xl font-bold">{t(taskFilter ? '此任务尚未关联工作会话' : '一起完成一组任务')}</h2>
        <p>{t('邀请成员后，可以发起圆桌提问、在任务下留言，或由本场负责人协调分工。')}</p>
        {taskFilter && !task?.can_offer && <a className="ui-next-action" href={agentSessionWorkspacePath(route)}>{t('查看项目全部会话')} →</a>}
      </section>)}
  </>;
}

function SessionCard({ user, route, item }: { user: AuthUser; route: WorkspaceRoute; item: AgentCollaborationSummary }) {
  const next = item.pending_lead_agent_code && availableMember(item, item.pending_lead_agent_code);
  return <a className="ws-card" href={agentSessionWorkspacePath(route, { sessionCode: item.collaboration_code, taskCode: route.taskCode,
    panel: !route.taskCode && item.task_count === 0 ? 'messages' : undefined })}>
    <div className="flex flex-wrap items-center gap-2">
      <span className="ws-tag" data-tone={item.status === 'active' ? 'green' : undefined}>{t(item.status === 'active' ? '进行中' : '已结束')}</span>
      {item.pending_count > 0 && <span className="ws-tag" data-tone="amber">{t('待我处理 {count} 项', { count: item.pending_count })}</span>}
      <span className="ml-auto text-slate-400" aria-hidden="true">↗</span>
    </div>
    <h2 className="line-clamp-2 text-lg font-bold" title={item.title}>{item.title}</h2>
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-slate-500">{t('本场负责人')}</span>
      <strong>{agentName(item, item.lead_agent_code)}</strong>
      {item.pending_lead_agent_code && <span className="text-amber-800">→ {next ? t('待 {name} 接任', { name: next.display_name }) : t('接任分身已不可用')}</span>}
    </div>
    <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3 text-xs text-slate-500">
      <span className="flex -space-x-1.5">{item.members.slice(0, 3).map(agent => <SessionPortrait key={agent.agent_code} userCode={user.code} agent={agent} />)}</span>
      <span>{t('{count} 位成员', { count: item.members.length })} · {t('{count} 项任务', { count: item.task_count })}</span>
      <time className="ml-auto" dateTime={item.updated_at}>{formatDateTime(item.updated_at, { month: 'short', day: 'numeric' })}</time>
    </div>
  </a>;
}

function StartSession({ user, project, route, options }: SessionProps & { options: AgentCollaborationOptions }) {
  const client = useQueryClient();
  const agents = options.agents.filter(agent => agent.available);
  const mine = agents.filter(agent => agent.is_mine && agent.owner_user_code === user.code);
  const [initiator, setInitiator] = useState(route.sessionInitiatorCode ?? (mine.length === 1 ? mine[0].agent_code : ''));
  const [members, setMembers] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [request] = useState(sessionAttempt);
  const guard = useDraftGuard(dirty, t('有未保存的修改，确定放弃吗？'));
  const selected = mine.find(agent => agent.agent_code === initiator);
  const missing = members.filter(code => !agents.some(agent => agent.agent_code === code));
  const contextTask = options.tasks.find(task => task.task_code === route.taskCode);
  const [title, setTitle] = useState(contextTask?.title.slice(0, 200) ?? '');
  const create = useMutation({
    mutationFn: (input: CreateAgentCollaboration) => startAgentSession(input),
    gcTime: 0, retry: false,
    onSuccess: () => void client.invalidateQueries({ queryKey: agentSessionKey(user.code, project.code) }),
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected || !title.trim() || create.isPending || members.length > 50 || missing.length) return;
    create.mutate(request({
      project_code: project.code, title: title.trim(), initiator_agent_code: selected.agent_code, member_agent_codes: members,
    }), { onSuccess: result => {
      // Per-call callbacks are skipped when the user has already navigated away.
      if (result.project_code !== project.code) return;
      guard.markSaved();
      navigateWorkspace(agentSessionWorkspacePath(route, { sessionCode: result.collaboration_code,
        taskCode: contextTask?.can_offer ? contextTask.task_code : undefined, panel: contextTask?.can_offer ? undefined : 'messages' }), { replace: true });
    } });
  }
  if (!mine.length) return <div className="ui-surface space-y-3 p-6">
    <p>{t('请先把自己的分身共享给当前项目。')}</p>
    <a href={agentFleetWorkspacePath(route)} className="ui-next-action">{t('我的 Agent')} →</a>
  </div>;
  return <form onSubmit={submit} onChange={() => setDirty(true)} className="ui-surface mx-auto max-w-3xl space-y-5 p-4 sm:p-6">
    <fieldset disabled={create.isPending} className="min-w-0 space-y-5 text-sm font-medium text-slate-700">
      <label className="block">{t('会话目标')}
        <input className={agentFieldClass} maxLength={200} required value={title} placeholder={t('例如，完成登录页的联调与验收准备')} onChange={e => setTitle(e.target.value)} />
      </label>
      <div>
        <label className="block">{t('发起分身 · 本场负责人')}
          <select className={agentFieldClass} required value={selected?.agent_code ?? ''} onChange={e => {
            const code = e.target.value;
            setInitiator(code);
            setMembers(previous => previous.filter(item => item !== code));
          }}>
            <option value="">{t('选择我的分身')}</option>
            {mine.map(agent => <option key={agent.agent_code} value={agent.agent_code}>{agentLabel(agent)}</option>)}
          </select>
        </label>
        {initiator && !selected && <p role="alert" className="text-amber-800">{t('原发起分身已不可用，请重新选择。')}</p>}
        <p className="ui-help mt-1">{t('负责人协调本场分工与答疑。每场独立，可在会话内移交。')}</p>
      </div>
      <fieldset className="min-w-0">
        <legend>{t('邀请成员')} · {t('已选 {count} 位', { count: members.length })}</legend>
        <p className="ui-help mt-1">{t('可稍后邀请。成员只会看到项目共享信息，加入会话不会自动接单。')}</p>
        {missing.length > 0 && <button type="button" className="mt-2 text-amber-800 underline" onClick={() => setMembers(members.filter(code => !missing.includes(code)))}>
          {t('移除 {count} 位已不可用的成员', { count: missing.length })}
        </button>}
        <div className="mt-2 grid max-h-72 gap-2 overflow-y-auto sm:grid-cols-2">
          {agents.filter(agent => agent !== selected).map(agent => {
            const checked = members.includes(agent.agent_code);
            return <label className="ws-choice" key={agent.agent_code}>
              <input type="checkbox" checked={checked} disabled={!checked && members.length >= 50} onChange={e =>
                setMembers(e.target.checked ? [...members, agent.agent_code] : members.filter(code => code !== agent.agent_code))} />
              <SessionPortrait agent={agent} userCode={user.code} />
              <span className="min-w-0"><strong>{agent.display_name}</strong> · {agent.owner_display_name}
                <span className="block text-xs text-slate-500">{agent.handle} · {t(agent.online ? '在线' : '离线')}</span>
              </span>
            </label>;
          })}
        </div>
      </fieldset>
      {contextTask && <p className="rounded-lg bg-blue-50 p-3 text-blue-900">{t(contextTask.can_offer
        ? '创建后可为当前任务提议分工，提交前还能确认执行分身和交付要求。' : '当前任务不可提议分工，请检查正式任务状态及已有分工。')}</p>}
    </fieldset>
    {create.isError && <p role="alert" className="text-sm text-rose-800">{userFacingError(create.error, 'write')}</p>}
    <div className="flex flex-wrap items-center justify-end gap-3 border-t border-slate-100 pt-4">
      <a className="ui-button ui-button-secondary" href={agentSessionWorkspacePath(route, { taskCode: route.taskCode })}>{t('取消')}</a>
      <button type="submit" className="ui-button ui-button-primary" disabled={create.isPending || !title.trim() || !selected || !!missing.length}>{t(create.isPending ? '创建中…' : '创建会话')}</button>
    </div>
  </form>;
}
