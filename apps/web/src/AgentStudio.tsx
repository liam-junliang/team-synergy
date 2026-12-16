import { useQuery } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { AgentHandleSchema, type RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import { portrait } from './agentPortrait';
import { agentHarnessLabels } from './AgentRegistrationFields';
import { AgentEquipment } from './AgentEquipment';
import { AgentIdentityHistory } from './AgentIdentityHistory';
import { AgentPersonality, type IdentityDraft } from './AgentPersonality';
import { AgentWorkHistory } from './AgentWorkHistory';
import { agentFleetKey, getAgentRuntime } from './agentNetworkApi';
import { safeCode } from './AgentStarter';
import type { ProjectSummary } from './api';
import { t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';
import { agentFleetWorkspacePath, agentSessionWorkspacePath, type WorkspaceRoute } from './workspaceRouting';
import './agentStudio.css';

function Companion({ look }: { look: number }) {
  return <div className="companion" aria-hidden="true">
    <span className="companion-orbit" />
    <span className="companion-orbit companion-orbit-tilt" />
    <img alt="" key={look} src={`/agent/companion-${look}.webp`} width="560" height="560" draggable={false} />
  </div>;
}

export function FirstCompanion({ create }: { create: () => void }) {
  return <section className="studio-sky studio-first">
    <div className="studio-body">
      <Companion look={0} />
      <div className="studio-about">
        <h2>{t('先给我一个名字')}</h2>
        <p>{t('可以一起写代码，也可以聊聊新点子。性格、技能和工作环境，随时都能调整。')}</p>
        <button className="studio-primary" type="button" onClick={create}>{t('创建 Agent 分身')}</button>
      </div>
    </div>
  </section>;
}

// Changing agents remounts the gallery. Keep its selection visible without scrolling the rest of the page.
function revealSelection(button: HTMLButtonElement | null) {
  const roster = button?.parentElement;
  if (!button || !roster) return;
  const item = button.getBoundingClientRect();
  const view = roster.getBoundingClientRect();
  if (item.left < view.left || item.right > view.right) {
    roster.scrollLeft += item.left - view.left + (item.width - view.width) / 2;
  }
}

type Section = 'history' | 'equipment' | 'local' | 'sharing' | 'revisions';
const sections: Record<Section, string> = { history: '工作经历', equipment: '已装备技能', local: '本机接入', sharing: '连接与共享', revisions: '成长史' };

export function AgentStudio({ agent, roster, select, project, projects, children, refresh, justCreated, context, onFork }: {
  context: WorkspaceRoute; onFork: (code: string) => void;
  agent: RegisteredAgentSummary; roster: RegisteredAgentSummary[]; select: (code: string) => void;
  project?: ProjectSummary; projects?: ProjectSummary[]; children: ReactNode; refresh: () => Promise<void>; justCreated: boolean;
}) {
  const [editing, setEditing] = useState<IdentityDraft>();
  const [section, setSection] = useState<Section>(agent.revoked_at ? 'sharing' : context.agentPanel ?? 'history');
  const [day, setDay] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const projectCode = project?.status === 'active' ? safeCode(project.code) : undefined;
  const runtime = useQuery({
    queryKey: [...agentFleetKey(agent.owner_user_code), 'runtime', agent.agent_code, projectCode],
    queryFn: ({ signal }) => getAgentRuntime(agent.agent_code, projectCode, signal),
    gcTime: 0, retry: false, enabled: !agent.revoked_at, refetchInterval: 30_000,
  });
  const profile = runtime.isSuccess && !runtime.isPaused && runtime.data.agent_code === agent.agent_code &&
    runtime.data.project_code === (projectCode ?? null) && !agent.revoked_at ? runtime.data : undefined;
  const look = portrait(agent);
  const client = t(agentHarnessLabels[agent.harness_kind] ?? agentHarnessLabels.custom);
  const bound = !!projectCode && !!agent.shared_in_current_project && agent.shared_project_codes.includes(projectCode) && !!profile?.project_bound;
  const pins = (profile?.equipped_skills ?? []).filter(skill => skill.scope_type === 'platform' || (bound && skill.project_code === projectCode));
  const openPanel = (tab: 'history' | 'equipment' | 'sharing') => {
    setSection(tab);
    if (tab === 'history') setDay('yesterday');
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: 'start' });
  };
  return <>
    <section aria-label={t('伙伴画廊')} className="studio-sky" data-look={look}>
      <div className="studio-body">
        <Companion look={look} />
        <div className="studio-about">
          <div className="studio-eyebrow">
            <span className={agent.online && !agent.revoked_at ? 'is-online' : undefined}>{t(agent.revoked_at ? '已吊销' : agent.online ? '在线' : '离线')}</span>
            <span>{agent.handle}</span>
            {profile && <span>v{profile.revision}</span>}
            {!agent.revoked_at && <button type="button" className="studio-client-settings" onClick={() => openPanel('sharing')}>
              {t('客户端设置 · {client}', { client })}<span aria-hidden="true"> ↓</span>
            </button>}
          </div>
          <h2>{agent.display_name}</h2>
          {runtime.isError ? <div className="space-y-2">
            <SkillError error={runtime.error} />
            <button type="button" className="ui-button ui-button-secondary" onClick={() => void runtime.refetch()}>{t('重试')}</button>
          </div> : <p className="line-clamp-3">{agent.revoked_at ? t('已吊销') : profile
            ? profile.persona || agent.description || t('还没有设定性格。可以从一次对话、一条约定开始。')
            : t('正在读取人格…')}</p>}
          {profile && <div className="studio-tags">
            {pins.length > 0 ? <>
              {pins.slice(0, 3).map(skill => <span key={skill.code}>{skill.name} · v{skill.revision}</span>)}
              {pins.length > 3 && <span>+{pins.length - 3}</span>}
            </> : agent.skills.length > 0 && <>
              {agent.skills.slice(0, 4).map((skill, i) => <span key={i}>{skill}</span>)}
              {agent.skills.length > 4 && <span>+{agent.skills.length - 4}</span>}
            </>}
            <button type="button" onClick={() => openPanel('equipment')}>{t(pins.length ? '调整技能' : '＋ 选择技能')}</button>
          </div>}
          {!agent.revoked_at && <div className="studio-actions">
            <button type="button" disabled={!profile} className="studio-primary" onClick={() => openPanel('history')}>
              {t('继续昨天的工作')}<span aria-hidden="true">↗</span>
            </button>
            <button type="button" className="studio-secondary" disabled={!profile} onClick={() => setEditing({})}>{t('人格与默契')}</button>
            {bound && context.projectCode === projectCode && <a className="studio-secondary"
              href={agentSessionWorkspacePath(context, { create: true, initiatorCode: agent.agent_code })}>{t('发起工作会话')} ↗</a>}
          </div>}
        </div>
      </div>
      {roster.length > 1 && <div className="studio-roster" role="group" aria-label={t('切换 Agent')}>
        {roster.map(item => <button type="button" key={item.agent_code} aria-pressed={item.agent_code === agent.agent_code}
          ref={item.agent_code === agent.agent_code ? revealSelection : undefined}
          onClick={() => select(item.agent_code)} title={item.handle}>
          <img alt="" src={`/agent/companion-${portrait(item)}.webp`} width="56" height="56" />
          <span className="min-w-0"><strong className="block truncate">{item.display_name}</strong>
            <span className="block truncate">{item.revoked_at ? t('已吊销') : item.unread_inbox_count > 0
              ? t('未读留言 {count} 条', { count: item.unread_inbox_count }) : item.handle}</span>
          </span>
        </button>)}
      </div>}
    </section>
    {justCreated && !agent.shared_project_codes.length && <p role="status" className="text-sm text-cyan-800">{t('分身已创建，尚未共享给任何项目。')}</p>}
    <div className="studio-panel" ref={panel} tabIndex={-1}>
      <div className="studio-switch" role="group" aria-label={t('Agent 详情')}>
        {(Object.keys(sections) as Section[]).map(tab => <button type="button" key={tab} aria-pressed={section === tab}
          disabled={!!agent.revoked_at && tab !== 'sharing'} onClick={() => setSection(tab)}>{t(sections[tab])}{tab === 'equipment' && pins.length > 0 && ' · ' + pins.length}</button>)}
      </div>
      {section === 'history' && profile && <AgentWorkHistory key={bound ? projectCode : 'private'} agent={agent}
        project={bound ? project : undefined} projects={projects} hasProject={!!context.projectCode} modelEnabled={profile.sleep_model_enabled}
        day={day} setDay={setDay} onLesson={lesson => setEditing({ lesson })} />}
      {section === 'equipment' && profile && <AgentEquipment agent={agent} bound={bound} key={bound ? projectCode : 'private'}
        context={context} refresh={refresh} />}
      {section === 'revisions' && profile && <AgentIdentityHistory owner={agent.owner_user_code} identity={profile}
        edit={setEditing} refresh={refresh} />}
      {section === 'local' && profile && <div className="space-y-4">
        {bound && <div className="ui-surface flex flex-wrap items-center justify-between gap-4 p-5">
          <div className="min-w-0 flex-1 basis-72">
            <h3 className="ui-section-title [overflow-wrap:anywhere]">{t('在本机使用 {agent}', { agent: agent.display_name })}</h3>
            <p className="ui-help mt-2">{t('选择客户端，复制一条命令即可接入当前项目。')}</p>
            {Array.isArray(agent.executors) && <button type="button" className="ui-next-action mt-2" onClick={() => openPanel('sharing')}>
              {t('查看后台执行器')} <span aria-hidden="true">→</span>
            </button>}
          </div>
          <a className="ui-button ui-button-primary" href={agentFleetWorkspacePath(context, {
            drawer: 'connect', setup: 'local', agentCode: agent.agent_code,
          })}>{t('选择客户端并接入')}</a>
        </div>}
        <details key={[context.projectCode, bound].join(':')} open={!bound}>
          <summary className="mb-2 cursor-pointer text-sm font-semibold text-slate-700">{t('在 Codex 工作区使用人格、技能和记忆')}</summary>
          <LocalCodex agent={agent} project={bound ? projectCode : undefined} unbound={!!context.projectCode && !bound} />
        </details>
      </div>}
      <div hidden={section !== 'sharing'}>{children}</div>
    </div>
    {editing && profile && <AgentPersonality identity={profile} {...editing} onFork={onFork} refresh={refresh} onClose={() => setEditing(undefined)} />}
  </>;
}

function LocalCodex({ agent, project, unbound }: { agent: RegisteredAgentSummary; project?: string; unbound: boolean }) {
  const [record, setRecord] = useState(false);
  const handle = AgentHandleSchema.safeParse(agent.handle);
  if (!handle.success) return null;
  const use = 'tsp agent use ' + handle.data.replace(/^@/, '') + ' --codex' + (project ? ' --project ' + project : '');
  const verify = t('请用 get_agent_runtime 核对当前伙伴是否为 {handle}，列出当前项目和已装备的技能版本。只读检查，不修改任何内容。', { handle: agent.handle });
  const step = 'inline-grid size-6 place-items-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-900';
  return <section className="ui-surface space-y-5 p-5 text-sm leading-6 text-slate-700">
    <h3 className="ui-section-title">{t('在本机使用 {agent}', { agent: agent.display_name })}</h3>
    <div className="grid items-start gap-5 lg:grid-cols-2 lg:gap-8">
      <div className="min-w-0 space-y-3">
        <h4 className="flex items-center gap-2 font-semibold text-slate-950"><span className={step}>1</span>{t('为工作目录选择伙伴')}</h4>
        <p>{t('安装并登录 tsp 后，在工作目录运行。新会话会读取人格、约定和技能摘要。在 Codex 的 /hooks 中核对并信任所需条目。')}</p>
        {unbound ? <p className="ui-help">{t('记录项目经历前，先在「连接与共享」中共享此 Agent。')}</p> :
          <label className="flex cursor-pointer items-start gap-2"><input type="checkbox" className="mt-1 size-4 shrink-0 accent-indigo-700"
            checked={record} onChange={event => setRecord(event.target.checked)} />
            {t('允许记录工作活动，并允许 MCP 写入进展。自动记录不发送完整对话。')}
          </label>}
        <CopyCommand command={use + (record && !unbound ? ' --record-work' : '')} />
      </div>
      <div className="min-w-0 space-y-3">
        <h4 className="flex items-center gap-2 font-semibold text-slate-950"><span className={step}>2</span>{t('连接技能、记忆和协作工具')}</h4>
        <p>{t('已接入 tsp mcp 的客户端需要重启连接。可用工具、技能与记忆仍取决于当前账号和项目授权。')}</p>
        {project ? <>
          <p className="ui-help">{t('首次连接此项目时，在同一目录运行下方命令，然后重启 Codex。')}</p>
          <CopyCommand command={'tsp agent connect --harness codex --project ' + project} />
        </> : <p className="ui-help">{t('首次连接时，在 Codex 添加本地 MCP 服务。命令填 tsp，参数填 mcp，工作目录与上一步保持一致。')}</p>}
      </div>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-indigo-50 p-4">
      <div className="min-w-0 flex-1 basis-72">
        <h4 className="font-semibold text-indigo-950">{t('在新会话里试一试')}</h4>
        <p className="mt-1 [overflow-wrap:anywhere]">{verify}</p>
      </div>
      <CopyCommand command={verify} copyLabel={t('复制验证提示')} compact />
    </div>
    <div className="flex flex-wrap gap-x-8 gap-y-3 text-sm">
      <p>{t('检查当前身份')} <code>tsp agent current</code></p>
      <p>{t('解除本地绑定')} <code>tsp agent clear</code></p>
    </div>
  </section>;
}
