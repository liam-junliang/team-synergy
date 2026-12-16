import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AgentHandleSchema, type AgentExecutorRole } from '../../../packages/contracts/src/agent-network';
import { useId, useRef, useState } from 'react';
import { ProjectSwitcher } from './ProjectSwitcher';
import { fetchEnvelope, getTask, listProjects, listTeams, type AuthUser, type ProjectSummary } from './api';
import { agentContextForProject, agentFleetWorkspacePath, parseWorkspacePath, safeAgentReturnPath, agentMemoryWorkspacePath, agentWorkspacePath, pluginWorkspacePath, type AgentWorkspaceContext, type WorkspaceRoute } from './workspaceRouting';
import { navigateWorkspace } from './workspaceNavigation';
import { t } from './i18n';
import { useLocale } from './useLocale';
import { DeviceAuthorization } from './DeviceAuthorization';
import { AgentChannelChoice, ProjectStart, type ProjectDiscovery, ConnectionCheck, JumpToConnectionCheck, LocalProjectBinding, safeCode, type ConnectionTarget } from './AgentStarter';
import { AgentUsageGuide } from './AgentUsageGuide';
import { CliInstaller } from './CliInstaller';
import { SkillsWorkbench, SkillSyncCommands, type SkillLibraryTab } from './SkillsWorkbench';
import { CopyCommand, SkillError } from './SkillShared';
import { clientConnectionUrls, cliConnectionArguments, cliLoginCommand, remoteMcpEndpoint, getPlatformClientConfig, PLATFORM_CLIENT_CONFIG_QUERY_KEY } from './platformClientConfig';
import { RemoteMcpConnectionGuide } from './RemoteMcpConnectionGuide';
import { McpConsentWorkspace } from './McpConsentWorkspace';
import { PluginWorkbench } from './PluginWorkbench';
import { LibraryHeading } from './ResourceLibrary';
import { MemoryCenterWorkbench } from './MemoryCenterWorkbench';
import { AgentCollabWorkbench } from './AgentCollabWorkbench';
import { AgentFleetWorkbench } from './AgentFleetWorkbench';

export function AgentConnectionWorkspace({ user, project, projects, discovery, retryProjects, setup, route, agent, identityPaused }: {
  discovery?: ProjectDiscovery;
  retryProjects?: () => void;
  agent?: ConnectionTarget['agent'];
  identityPaused?: boolean;
  user: AuthUser; project?: ProjectSummary; projects?: ProjectSummary[]; setup?: WorkspaceRoute['agentSetup']; route?: WorkspaceRoute;
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<'remote' | 'local'>(setup ? 'local' : 'remote');
  const mode = route ? setup ? 'local' : 'remote' : selected;
  const current = project?.status === 'active' && safeCode(project.code)
    && (!route?.projectCode || route.projectCode === project.code) ? project : undefined;
  const from = safeAgentReturnPath(current && route?.agentReturnPath, current?.code);
  const returning = parseWorkspacePath(from);
  const taskCode = !agent && current && returning.view === 'board' ? safeCode(returning.taskCode) : undefined;
  // A pasted link alone cannot establish that a task belongs to a project.
  const task = useQuery({ queryKey: ['task', taskCode], queryFn: () => getTask(taskCode ?? ''), enabled: !!taskCode, retry: false });
  const inProject = !!current && !!taskCode && task.isSuccess && task.data?.code === taskCode && task.data.project_code === current.code;
  const triggerId = useId();
  const channels = useRef<HTMLDivElement>(null);
  const noProjects = !agent && !current && discovery === 'empty';
  const target: ConnectionTarget = {
    noProjects,
    agent, goal: route?.agentGoal,
    onGoalChange: route ? goal => navigateWorkspace(agentFleetWorkspacePath(route, { drawer: 'connect', setup, goal }), { replace: true }) : undefined,
    onChooseProject: route ? () => {
      const trigger = document.getElementById(triggerId);
      trigger?.scrollIntoView({ block: 'start' });
      trigger?.focus({ preventScroll: true });
      trigger?.click();
    } : undefined,
    account: user.account, project: current, taskCode: inProject ? taskCode : undefined,
    returnPath: taskCode && !inProject ? undefined : from,
  };
  function switchMode(value: 'remote' | 'local') {
    const button = channels.current?.querySelector<HTMLButtonElement>(`button[value="${value}"]`);
    if (button && button !== document.activeElement) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'center' });
    }
    if (!route) return setSelected(value);
    navigateWorkspace(agentFleetWorkspacePath(route, { drawer: 'connect', setup: value === 'local' ? 'local' : undefined, agentCode: agent?.agent_code, goal: route.agentGoal }), { replace: true });
  }
  if (agent) return <>
    <div className="mb-4 flex min-w-0 flex-wrap items-center gap-3">
      <AgentChannelChoice ref={channels} selected={mode} onChange={switchMode} localLabel={t('本机分身')} />
      <span className="text-sm text-slate-600 [overflow-wrap:anywhere]">
        {agent.display_name} · {agent.handle}{current && <> · {current.name}</>}
      </span>
    </div>
    {mode === 'remote'
      ? <RemoteMcpConnectionGuide key={agent.agent_code} identityPaused={identityPaused} accountCode={user.code}
        projects={projects} target={target} onLocalSetup={() => switchMode('local')} />
      : identityPaused ? <div role="alert" className="ui-surface space-y-3 p-4 text-sm">
        <p>{t('暂时无法核对分身和项目。请恢复连接后重试。')}</p>
        <button type="button" className="ui-button ui-button-secondary" onClick={() => {
          void client.invalidateQueries({ queryKey: ['agent-fleet', user.code] });
          if (route?.projectCode) void client.invalidateQueries({ queryKey: ['project', route.projectCode] });
        }}>{t('重试')}</button>
      </div> : <CliConnectionGuide user={user} {...target} onRemoteSetup={() => switchMode('remote')} />}
  </>;
  return <>
    <div className="mb-4 space-y-2">
      {!agent && !current && (noProjects || discovery === 'failed')
        ? <div className="ui-surface p-3 text-sm text-slate-700"><ProjectStart state={discovery} retry={retryProjects} /></div>
        : route && <div className="relative flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-medium text-slate-700">{t('当前项目')}</span>
        <ProjectSwitcher route={route} inline triggerId={triggerId} currentProjectName={current?.name} />
        {current && <code className="text-xs text-slate-500 [overflow-wrap:anywhere]">{current.code}</code>}
      </div>}
      <p className="text-sm leading-6 text-slate-700">{t('查资料和协作选 HTTP Connector。需要在本机处理代码、工作树或会话采集时选 CLI。')}</p>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <AgentChannelChoice ref={channels} selected={mode} onChange={switchMode} recommended />
        <details className="min-w-0 flex-1 basis-44 text-xs leading-5 text-slate-600">
          <summary className="w-fit cursor-pointer py-2 font-semibold text-cyan-800">{t('两种接入方式对比')}</summary>
          <p>{t('无需下载 Connector 或安装 CLI。在支持远程 HTTP MCP 与 OAuth 的 Agent 中添加服务地址，完成浏览器授权后即可使用。')}</p>
          <p className="mt-2">{t('本机 Git 工作树执行、代码交付提验、技能同步或批量命令行操作。')}</p>
        </details>
      </div>
      {taskCode && !inProject && <p role="status" className="ui-help">{t(task.isPending ? '正在核对任务所属项目…' : '无法核对任务所属项目。以下只提供项目指令。')}</p>}
    </div>
    {mode === 'remote' ? <RemoteMcpConnectionGuide key={user.code} identityPaused={identityPaused} accountCode={user.code} projects={projects} target={target} onLocalSetup={() => switchMode('local')} />
      : <CliConnectionGuide user={user} {...target} teamCode={current ? route?.teamCode : undefined} onRemoteSetup={() => switchMode('remote')} captureSetup={setup === 'capture'} />}
  </>;
}

const backgroundRequirements = {
  codex: '请先登录 Codex CLI。',
  claudecode: '请先登录 Claude Code CLI。',
  dsh: '请使用 npm 安装的 DSH，选好默认模型并完成授权。无需打开网页。',
  opencode: '目前仅支持在 opencode.json 中显式配置的免密本机回环 OpenAI 兼容模型。',
};

function QuickAgentConnection({ agent, projectCode, handle, addresses, background: requestedBackground, onBackgroundChange }: {
  agent: NonNullable<ConnectionTarget['agent']>; projectCode: string; handle: string; addresses: string;
  background: boolean; onBackgroundChange: (enabled: boolean) => void;
}) {
  const [harness, setHarness] = useState(() => localHarnesses.find(item => item.value === agent.harness_kind)?.value ?? 'codex');
  const [wake, setWake] = useState(false);
  const [privateChat, setPrivateChat] = useState(false);
  const [role, setRole] = useState<AgentExecutorRole | 'default'>('default');
  const mcpOnly = harness === 'antigravity';
  const background = requestedBackground && !mcpOnly;
  const canWake = !background && (harness === 'codex' || harness === 'dsh');
  const primary = background && agent.executors?.find(item => item?.project_code === projectCode && (item.role === 'fixed' || item.role === 'preferred'));
  const hostFlags = '--harness ' + harness + (background ? ` --background --project ${projectCode} --agent-code ${agent.agent_code}` : '');
  function resetOptions() {
    setRole('default');
    setWake(false);
    setPrivateChat(false);
  }
  const command = `tsp agent connect --harness ${harness} --project ${projectCode} --agent "${handle}" ${addresses} --agent-code ${agent.agent_code}`
    + (background ? ' --background' + (role === 'default' ? '' : ' --role ' + role) : canWake && wake ? ' --wake' : '')
    + (privateChat ? ' --private-chat' : '');
  return <section className="ui-surface space-y-3 p-4 sm:p-5">
    {Array.isArray(agent.executors) ? <div role="group" className="studio-mode w-fit max-w-full" aria-label={t('本机接入方式')}>
      <button type="button" name="local_mcp" aria-pressed={!background} onClick={() => {
        if (background) { resetOptions(); onBackgroundChange(false); }
      }}>{t('本地 MCP')}</button>
      <button type="button" name="background" disabled={mcpOnly} className="disabled:cursor-not-allowed disabled:opacity-50" aria-pressed={background} onClick={() => {
        if (!mcpOnly && !background) { resetOptions(); onBackgroundChange(true); }
      }}>{t('后台协作')}</button>
    </div> : <p className="ui-help">{t('当前平台暂未提供后台协作。可继续使用本地 MCP。')}</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="ui-section-title">{t('一键接入分身')}</h2>
      <label className="grid w-full grid-cols-[auto_minmax(0,1fr)] items-center gap-2 text-sm font-medium text-slate-700 sm:w-auto sm:grid-cols-[auto_9rem]">
        {t('Agent 客户端')}
        <select name="local_harness" className="form-control min-w-0" value={harness} onChange={event => {
          const next = event.target.value as typeof harness;
          if (next === 'antigravity' && background) onBackgroundChange(false);
          setHarness(next);
          resetOptions();
        }}>
          {localHarnesses.map(item => <option key={item.value} value={item.value}>{!background && item.value === 'dsh' ? 'DSH Web' : item.label}</option>)}
        </select>
      </label>
    </div>
    {mcpOnly && <p role="status" className="ui-help">{t('Antigravity 通过 agy 接入本地 MCP，暂不支持后台自动唤醒。')}</p>}
    <p className="text-sm leading-6 text-slate-700 [overflow-wrap:anywhere]">{background
      ? <>{t(backgroundRequirements[harness])} {t('在任意目录运行即可启动后台服务，无需 MCP。')}</>
      : t('在项目目录运行。CLI 和本地 MCP 共用设备登录，首次使用会引导你授权。')}</p>
    <div className="space-y-2 text-sm text-slate-700">
      {background && <div className="space-y-1 rounded-lg bg-slate-50 p-3">
        <label className="flex flex-wrap items-center justify-between gap-2 font-medium">
          {t('执行器角色')}
          <select name="executor_role" className="form-control min-w-0 max-w-full flex-1 basis-44" value={role}
            onChange={event => setRole(event.target.value as typeof role)}>
            <option value="default">{t('默认（首次固定）')}</option>
            <option value="fixed">{t('固定执行器')}</option>
            <option value="preferred">{t('首选执行器')}</option>
            <option value="backup" disabled={!primary}>{t(primary ? '备用执行器' : '备用执行器（需先接入主机）')}</option>
          </select>
        </label>
        <p className="ui-help">{t(role === 'default' ? '首次接入固定到此设备，重新接入保留原角色。'
          : role === 'fixed' ? '仅在此设备处理。离线时等待，不自动切换。'
          : role === 'preferred' ? '优先使用此设备。不可用时允许已启用的备用执行器接管。'
            : '仅在首选执行器不可用时接管。固定模式下待命。')}</p>
        {primary && role !== 'backup' && <p className="ui-help text-amber-900 [overflow-wrap:anywhere]">
          {t('已有主执行器「{device}」。新增设备请先选备用，再到「连接与共享」确认切换。', { device: primary.device_name })}
        </p>}
      </div>}
      {canWake && <label className="flex items-start gap-2">
        <input type="checkbox" name="wake" className="mt-0.5 size-4 shrink-0 accent-cyan-700" checked={wake} onChange={event => setWake(event.target.checked)} />
        {t('启用自动唤醒（{host}）', { host: harness === 'dsh' ? 'DSH Web' : 'Codex' })}
      </label>}
      {wake && canWake && <p className="ui-help pl-6">{t(harness === 'dsh'
        ? '请在 DSH Web 中选择默认模型并保持运行。'
        : '请先登录 Codex CLI，并保持本地 MCP 进程运行。')}</p>}
      {wake && canWake && agent.executor_managed && <p className="ui-help pl-6 text-amber-900">
        {t('本项目的自动应答由后台管理。要让客户端接管，请在「连接与共享」断开所有后台执行器并恢复客户端自动应答。')}
      </p>}
      <label className="flex items-start gap-2">
        <input type="checkbox" name="private_chat" className="mt-0.5 size-4 shrink-0 accent-cyan-700" checked={privateChat} onChange={event => setPrivateChat(event.target.checked)} />
        {t('同时允许与本账号的其他分身私聊（不限当前项目）')}
      </label>
    </div>
    <CopyCommand command={command} copyLabel={t('复制接入命令')} />
    <p className="ui-help">{t(background
      ? '只自动应答收件规则允许的只读咨询。每个绑定每天默认最多尝试调用模型 50 次，可能产生费用。'
      : canWake ? '接入后请启动或重启客户端。在线仅表示最近收到心跳。启用唤醒后，只会自动回复收件规则允许的只读咨询。'
        : '接入后请启动或重启客户端。在线仅表示最近收到心跳。')}</p>
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t(background ? '检查或断开后台执行器' : '检查或断开本机连接')}</summary>
      <p className="ui-help">{t(background ? '用此命令检查本项目的分身绑定。接入时可加 --daily-limit 指定每天的模型调用上限（1 至 1000）。'
        : '检查当前分身、心跳和监听状态。遇到已有配置冲突时，先核对配置再决定是否切换。')}</p>
      <CopyCommand command={'tsp agent doctor ' + hostFlags} />
      <p className="ui-help">{t(background ? '请在对应设备上核对客户端后，单独运行此命令。' : '要断开所选客户端的本机接入，请单独运行下方命令。')}</p>
      <CopyCommand command={'tsp agent disconnect ' + hostFlags} />
    </details>
  </section>;
}

function BackgroundServiceGuide() {
  return <section className="ui-surface space-y-3 p-4 sm:p-5">
    <h2 className="ui-section-title">{t('检查后台服务')}</h2>
    <p className="ui-help">{t('tspd 随本机 tsp 一起安装。请在执行设备上更新 tsp，再接入后台协作。')}</p>
    <p className="text-sm leading-6 text-slate-700">{t('在执行设备上核对服务、客户端和模型。设备在线只代表收到心跳，能否自动应答取决于执行器的实际能力。')}</p>
    <CopyCommand command="tsp service status" />
    <CopyCommand command="tsp service doctor" />
    <p className="ui-help">{t('在「我的 Agent → 连接与共享」查看当前项目的执行器、最近心跳和应答记录。')}</p>
    <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('管理本机服务')}</summary>
      <p className="ui-help">{t('以下操作会影响本机服务管理的所有分身。确认后在本机终端单独执行所需命令。')}</p>
      <CopyCommand command="tsp service start" />
      <CopyCommand command="tsp service restart" />
      <CopyCommand command="tsp service stop" />
      <p className="ui-help pt-2">{t('登录自启默认关闭。启用后，服务会在你登录系统时启动。可单独查看状态、启用或关闭。')}</p>
      <CopyCommand command="tsp service autostart status" />
      <CopyCommand command="tsp service autostart enable" />
      <CopyCommand command="tsp service autostart disable" />
    </details>
  </section>;
}

function LocalCollaborationSetup({ agent, project, ...target }: ConnectionTarget & {
  agent: NonNullable<ConnectionTarget['agent']>;
}) {
  const parsed = AgentHandleSchema.safeParse(agent.handle);
  const projectCode = project?.status === 'active' ? safeCode(project.code) : undefined;
  if (!parsed.success || agent.revoked_at || !safeCode(agent.agent_code) || (project && !projectCode)) {
    return <p role="alert" className="ui-surface p-4 text-sm">{t('请返回我的 Agent，核对分身名称、状态和项目共享范围。')}</p>;
  }
  const command = 'tsp mcp --agent "' + parsed.data + '"' + (projectCode ? ' --project ' + projectCode + ' --lock-project' : '');
  const manual = <div className="space-y-2">
    <p className="ui-help">{t('在支持 stdio 的 MCP 客户端里添加下方启动命令。若已接入，直接核对客户端里的分身编码和工具。')}</p>
    <CopyCommand command={command} />
    <p className="ui-help">{t(projectCode
      ? '这条命令固定当前项目。只需查目录时，在末尾加 --read-only。只读会话无法收发消息。'
      : '私聊时不要指定项目。先在网页确认对方是本账号下另一个分身，发送前再次核对目标。')}</p>
    <p className="ui-help">{t('这条带 --agent 的命令只提供协作工具。如需同时使用人格、技能和记忆，请在「我的 Agent → 本机接入」中连接 Codex 工作区。')}</p>
  </div>;
  return <ConnectionCheck {...target} mode="local" agent={agent} project={project}>
    {projectCode ? <details className="space-y-2">
      <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('高级选项：手动配置 stdio')}</summary>
      {manual}
    </details> : manual}
  </ConnectionCheck>;
}

export function CliConnectionGuide({ user, project, taskCode, returnPath, teamCode, captureSetup, onRemoteSetup, ...verification }: ConnectionTarget & { user: AuthUser; teamCode?: string; captureSetup?: boolean; onRemoteSetup?: () => void }) {
  const [backgroundTarget, setBackgroundTarget] = useState<string>();
  const settings = useQuery({ queryKey: PLATFORM_CLIENT_CONFIG_QUERY_KEY, queryFn: getPlatformClientConfig, retry: false });
  if (settings.isPending) return <p role="status" className="p-6 text-sm text-slate-500">{t('正在读取平台接入配置…')}</p>;
  if (settings.isError) return <div className="space-y-3"><SkillError error={settings.error} /><button type="button" className="ui-button ui-button-secondary" onClick={() => void settings.refetch()}>{t('重新读取接入配置')}</button></div>;
  const currentOrigin = typeof window === 'undefined' ? 'https://platform.example.com' : window.location.origin;
  const { apiUrl } = clientConnectionUrls(settings.data, currentOrigin);
  const projectCode = project?.status === 'active' ? safeCode(project.code) : undefined;
  const capturePanel = <LocalAgentSetup key={`${user.code}:${projectCode ?? ''}`} accountCode={user.code} projectCode={projectCode}
    teamCode={projectCode ? teamCode : undefined} agentReturnPath={projectCode ? returnPath : undefined} expanded={captureSetup} />;
  const agent = verification.agent;
  const handle = AgentHandleSchema.safeParse(agent?.handle);
  const quick = projectCode && agent && !agent.revoked_at && safeCode(agent.agent_code) && agent.shared_project_codes?.includes(projectCode) && handle.success;
  const quickKey = [user.code, projectCode, agent?.agent_code, agent?.harness_kind, Array.isArray(agent?.executors)].join(':');
  const background = !!quick && Array.isArray(agent?.executors) && quickKey === backgroundTarget;
  const setup = <>
      <CliInstaller apiUrl={apiUrl} onRemoteSetup={!captureSetup && remoteMcpEndpoint(settings.data, currentOrigin) ? onRemoteSetup : undefined} />
      <section className="ui-surface p-4 sm:p-5">
        <h2 className="ui-section-title">2. {t('授权本机设备')}</h2>
        <p className="mb-4 mt-2 text-sm leading-6 text-slate-500">{t('执行后会打开浏览器。登录平台、核对终端中的授权码并确认，即可授权当前 CLI；无需管理员签发令牌。')}</p>
        <CopyCommand command={cliLoginCommand(settings.data, currentOrigin)} />
        <p className="mt-3 text-xs leading-5 text-slate-500">{t('接入地址由系统管理员统一配置；未配置时使用当前站点地址。')}</p>
        <p className="mt-2 text-xs leading-5 text-slate-500">{t('无法自动打开浏览器时，添加 --no-browser，并在浏览器打开终端提供的授权地址。')}</p>
        <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
          <p className="mb-2 text-xs font-semibold text-slate-700">{t('验证授权与环境体检')}</p>
          <CopyCommand command={'tsp auth whoami\ntsp auth status\ntsp doctor'} />
          <p className="mt-2 text-xs leading-5 text-slate-500">{t('tsp doctor 会一次检查可执行文件路径、PATH 重复项、登录凭据与平台接口连通耗时。')}</p>
        </div>
      </section>
  </>;
  return <div className="grid items-start gap-4 lg:grid-cols-2">
    {captureSetup && <div className="min-w-0 lg:col-span-2">{capturePanel}</div>}
    <div className="min-w-0 space-y-4">
      {quick ? <>
        <QuickAgentConnection key={quickKey} background={background} onBackgroundChange={value => setBackgroundTarget(value ? quickKey : undefined)}
          agent={agent} projectCode={projectCode} handle={handle.data} addresses={cliConnectionArguments(settings.data, currentOrigin)} />
        <details className="space-y-3">
          <summary className="cursor-pointer text-sm font-semibold text-cyan-800">{t('安装 tsp 或单独授权设备')}</summary>
          {setup}
        </details>
      </> : <><JumpToConnectionCheck />{setup}</>}
    </div>
    <div className="min-w-0 space-y-4">
      {background ? <BackgroundServiceGuide /> : verification.agent ? <LocalCollaborationSetup {...verification} agent={verification.agent} project={project} returnPath={returnPath} /> : <>
      <ConnectionCheck {...verification} mode="local" account={user.account} project={project} taskCode={taskCode} returnPath={returnPath}>
        <details className="text-sm">
          <summary className="cursor-pointer font-semibold text-cyan-800">{t('直接在终端验证')}</summary>
          <p className="mb-4 mt-2 text-sm leading-6 text-slate-500">{projectCode ? t('以下命令直接指定所选项目，无需先绑定工作目录。') : t('连接后先列出可访问项目，再为读取工具传入 projectCode。')}</p>
          <CopyCommand command={projectCode ? `tsp auth whoami\ntsp tools call get_project_delivery_brief --project ${projectCode}\ntsp task list --project ${projectCode} --assigned-to me\ntsp docs index --project ${projectCode} --limit 10`
            : 'tsp tools call get_connection_context\ntsp project list'} />
          <p className="mt-2 text-xs leading-5 text-slate-500">{t('CLI 按当前账号权限访问项目。projectCode 只影响本次工具调用，工作区绑定是可选默认值。')}</p>
        </details>
      </ConnectionCheck>
      <details className="ui-surface p-4">
        <summary className="cursor-pointer text-sm font-semibold">{t('可选：绑定本机工作区')}</summary>
        <p className="mb-3 mt-2 text-xs leading-5 text-slate-500">{t('经常在同一目录使用 CLI 时，可保存默认项目；启用会话采集前必须核对工作区绑定。')}</p>
        {projectCode ? <LocalProjectBinding projectCode={projectCode} /> : <p className="text-xs text-slate-500">{t('在接入页上方选择项目后，这里会显示绑定命令。')}</p>}
      </details>
      {!captureSetup && capturePanel}
      <details className="ui-surface p-4" aria-label={t('CLI 使用说明')}>
        <summary className="cursor-pointer text-sm font-semibold">{t('通过 CLI 调用工具')}</summary>
        <p className="mb-3 mt-2 text-sm leading-6 text-slate-500">{t('先查看工具目录和检索说明，再用 --project 或输入中的 projectCode 指定项目；已有工作区绑定时也可沿用默认项目。')}</p>
        <CopyCommand command={`tsp tools list\ntsp memory guidance\ntsp tools call ${projectCode ? `read_code_catalog --project ${projectCode}` : 'list_projects'}`} />
        <p className="mt-4 text-xs leading-5 text-slate-500">{t('接入后先检查项目资料目录或代码目录，确认返回的是当前项目。个人记忆仅本人可见，工作偏好不代表提交、推送或合并授权。')}</p>
      </details>
      <details className="ui-surface p-4">
        <summary className="cursor-pointer text-sm font-semibold">{t('可选：同步项目技能')}</summary>
        <p className="mb-4 mt-3 text-sm leading-6 text-slate-600">{t('项目管理员在技能库固定采用的版本；本机同步只下载已启用且当前仍有授权的技能。')}</p>
        {projectCode ? <SkillSyncCommands projectCode={projectCode} />
          : <p className="mb-3 text-sm text-slate-500">{t('先选择项目，再查看技能同步命令。')}</p>}
        <p className="text-xs leading-5 text-slate-500">{t('同步不会执行包内脚本；遇到本地修改或同名文件会报告冲突并保留原文件。')}</p>
      </details>
      <details className="ui-surface p-4">
        <summary className="cursor-pointer text-sm font-semibold">{t('常见问题')}</summary>
        <dl className="mt-4 space-y-4 text-sm">
          <div><dt className="font-semibold">{t('找不到 tsp 命令')}</dt><dd className="mt-1 text-slate-500">{t('重开终端以加载 PATH；仍不可用时，按安装脚本输出的路径运行 tsp，或重新执行安装脚本。')}</dd></div>
          <div><dt className="font-semibold">{t('认证或项目访问失败')}</dt><dd className="mt-1 text-slate-500">{t('先执行 tsp auth whoami 核对账号，再检查 API 地址、设备授权和项目成员权限。初始密码需要先修改。')}</dd></div>
          <div><dt className="font-semibold">{t('CLI 没有读到目标项目')}</dt><dd className="mt-1 text-slate-500">{t('先用 tsp tools call get_connection_context 核对账号，再用 tsp tools call list_projects 发现项目。每次调用用 --project 指定目标，或核对 tsp project current 中的默认项目。')}</dd></div>
          <div><dt className="font-semibold">{t('需要自动整理会话')}</dt><dd className="mt-1 text-slate-500">{t('HTTP Connector 和 CLI 提供按需调用的工具。会话采集需本人单独启用对应宿主的 Hook 或插件；连接成功不代表聊天已保存。')}</dd></div>
          <div><dt className="font-semibold">{t('技能不可同步')}</dt><dd className="mt-1 text-slate-500">{t('检查项目是否启用该版本、共享是否有效，以及新增外部成员后是否需要源管理员扩大授权。')}</dd></div>
        </dl>
      </details>
      </>}
    </div>
  </div>;
}

const localHarnesses = [
  { value: 'codex', label: 'Codex' },
  { value: 'dsh', label: 'DSH' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'claudecode', label: 'Claude Code' },
  { value: 'antigravity', label: 'Antigravity' },
] as const;

type CapturePreflight = { serviceEnabled: boolean; allowed: boolean; reason: 'memory_capture_disabled' | 'memory_forbidden' | null };

function LocalAgentSetup({ accountCode, projectCode, teamCode, agentReturnPath, expanded }: AgentWorkspaceContext & { accountCode: string; expanded?: boolean }) {
  const [harness, setHarness] = useState<(typeof localHarnesses)[number]['value']>('codex');
  const [capture, setCapture] = useState(false);
  const captureAvailable = harness !== 'claudecode' && harness !== 'antigravity';
  const checkRequested = Boolean(projectCode && capture && captureAvailable);
  const preflight = useQuery({
    queryKey: ['memory-capture-preflight', accountCode, projectCode],
    queryFn: ({ signal }) => fetchEnvelope<CapturePreflight>(`/projects/${encodeURIComponent(projectCode ?? '')}/memory/capture-preflight`, { signal }),
    enabled: checkRequested,
    retry: false,
  });
  const checking = preflight.isPending || preflight.isFetching;
  const ready = checkRequested && !checking && preflight.isSuccess &&
    preflight.data?.serviceEnabled === true && preflight.data.allowed === true && preflight.data.reason === null;
  let checkMessage = t('暂时无法核对采集条件，请重试。');
  if (checking) checkMessage = t('正在检查采集服务与项目权限…');
  else if (ready) checkMessage = t('服务与项目权限检查通过。请在本机继续安装。');
  else if (preflight.isSuccess && preflight.data?.reason === 'memory_capture_disabled') checkMessage = t('平台尚未开启会话采集服务。');
  else if (preflight.isSuccess && preflight.data?.reason === 'memory_forbidden') checkMessage = t('当前账号没有此项目的会话采集权限。');

  return <details open={expanded} className="ui-surface p-4">
    <summary className="cursor-pointer text-sm font-semibold">{t('可选：配置会话采集')}</summary>
    <p className="mt-2 text-sm leading-6 text-slate-600">{t('Connector 读取记忆无需本地采集。只有你决定保存当前工作区的新会话时，才安装对应宿主的 Hook 或插件。')}</p>
    <label className="ui-field-label mt-3 block max-w-xs">{t('Agent 宿主')}
      <select className="form-control mt-2" value={harness} onChange={event => {
        const selected = localHarnesses.find(option => option.value === event.target.value);
        if (selected) { setHarness(selected.value); setCapture(false); }
      }}>{localHarnesses.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
    </label>
    {captureAvailable ? <label className="mt-3 flex items-start gap-2 text-sm text-slate-700">
      <input type="checkbox" className="mt-1 accent-cyan-700" checked={capture} disabled={!projectCode} onChange={event => setCapture(event.target.checked)} />
      <span>{t('检查当前工作区的采集接入条件')}</span>
    </label> : <p className="mt-3 text-sm text-slate-600">{t(harness === 'antigravity'
      ? 'Antigravity 暂不支持会话采集。' : 'Claude Code 可使用 HTTP Connector；会话采集暂未开放。')}</p>}
    {checkRequested && <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
      <p role="status">{checkMessage}</p>
      {!checking && !ready && <button type="button" className="ui-context-action" onClick={() => void preflight.refetch()}>{t('重新检查采集条件')}</button>}
    </div>}
    {ready && <div className="mt-3 space-y-2 text-sm leading-6 text-slate-600">
      <p>{t('在工作区根目录核对 CLI 登录账号与绑定项目 {project}。两项相符后再执行安装。', { project: projectCode ?? '' })}</p>
      <CopyCommand command={'tsp auth whoami\ntsp project current'} />
      <p>{t('重开宿主并开启新会话。采集会把该工作区中受支持的操作者输入发送到平台整理。')}
        {harness === 'codex' && <> {t('Codex 需在 /hooks 中审阅并信任采集定义。')}</>}</p>
      <CopyCommand command={`tsp memory native install --harness ${harness}`} />
    </div>}
    {projectCode && captureAvailable && <details className="mt-3 text-sm">
      <summary className="cursor-pointer font-semibold">{t('诊断或停止本机采集')}</summary>
      <div className="mt-2 space-y-2 text-slate-600">
        <p>{t('在对应设备的工作区根目录运行诊断。在记忆中心用采集编号核对服务回执。')}</p>
        <CopyCommand command={`tsp memory native doctor --harness ${harness}`} />
        <p>{t('停止当前工作区的采集')}</p>
        <CopyCommand command={`tsp memory native uninstall --harness ${harness}`} />
      </div>
    </details>}
    <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs leading-5 text-slate-600">{t('未内置采集 Hook 的宿主（如 Antigravity、Cursor 或其他自定义宿主）无需安装本机采集，可直接通过 HTTP Connector 或 tsp 按需读写项目与个人记忆。')}</p>
    <a className="ui-context-action mt-3 inline-block" href={agentMemoryWorkspacePath({ projectCode, teamCode, agentReturnPath }, { view: 'processing' })}>{t('在记忆中心查看采集结果')}</a>
    {!projectCode && <p className="mt-3 text-sm text-slate-600">{t('在接入页上方选择一个已启用的项目，再配置会话采集。')}</p>}
  </details>;
}

export function AgentWorkspace({ route, user, guideProject, guideProjectPaused }: { route: WorkspaceRoute; user: AuthUser; guideProject?: ProjectSummary; guideProjectPaused?: boolean }) {
  useLocale();
  if (route.agentTab === 'authorize') return <DeviceAuthorization key={route.authorizationCode ?? ''} user={user} code={route.authorizationCode} />;
  if (route.agentTab === 'mcp-consent') return <McpConsentWorkspace key={`${user.code}:${route.mcpConsentRequest ?? ''}`} request={route.mcpConsentRequest} user={user} />;
  if (route.agentTab === 'fleet') return <AgentFleetRoute route={route} user={user} project={guideProject} projectPaused={guideProjectPaused} />;
  if (route.agentTab === 'collab' || !route.agentTab) return <AgentCollabWorkbench route={route} user={user} project={guideProjectPaused ? undefined : guideProject} />;
  if (route.agentTab === 'plugins') {
    const view = route.pluginView ?? 'market';
    return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50">
      <section className="mx-auto max-w-[1280px] px-4 pb-8 pt-5 sm:px-6">
        <LibraryHeading route={route} view={view} />
        <PluginWorkbench key={[user.code, view, route.projectCode, route.pluginCode, route.pluginRevision, route.pluginSkillCode].join(':')}
          accountCode={user.code} view={view} projectCode={route.projectCode} project={guideProject} libraryContext={route}
          initialCode={route.pluginCode} initialRevision={route.pluginRevision} initialSkillCode={route.pluginSkillCode}
          hrefForView={(next) => pluginWorkspacePath(route, { view: next })}
          onOpenProjectDraft={({ code, revision }) => navigateWorkspace(pluginWorkspacePath(route, { view: 'project', code, revision }))} />
      </section>
    </main>;
  }
  if (route.agentTab === 'memory') {
    return <MemoryCenterWorkbench
      key={user.code}
      ownerCode={user.code}
      initialProject={route.projectCode}
      initialTab={route.memoryView ?? (route.projectCode ? 'projects' : 'overview')}
      initialNodeKey={route.memoryNode}
      initialExperienceCode={route.experienceCode}
      showSources={route.memorySources}
      showTree={route.memoryTree}
      personalProject={route.personalMemoryProject}
      embeddedInAgent
      teamCode={route.teamCode}
      agentReturnPath={route.agentReturnPath}
      onRouteChange={next => navigateWorkspace(agentMemoryWorkspacePath(
        agentContextForProject(route, next.projectCode),
        { view: next.tab, node: next.nodeKey, experienceCode: next.experienceCode, showSources: next.showSources, showTree: next.showTree, sourceProject: route.personalMemoryProject },
      ))}
    />;
  }
  return <AgentLibraryWorkspace route={route} user={user} />;
}

function AgentFleetRoute({ route, user, project, projectPaused }: { route: WorkspaceRoute; user: AuthUser; project?: ProjectSummary; projectPaused?: boolean }) {
  const projects = useQuery({
    queryKey: ['projects', 'agent', user.code],
    queryFn: () => listProjects(),
    enabled: !route.projectCode || route.agentDrawer === 'connect',
  });
  const discovery = projects.isError || projects.isPaused ? 'failed' : projects.isPending ? 'pending'
    : projects.data.length ? 'available' : 'empty';
  const retryProjects = () => void projects.refetch();
  const visibleProjects = projects.isSuccess && !projects.isPaused ? projects.data : undefined;
  return <AgentFleetWorkbench route={route} user={user} project={project} projects={visibleProjects} discovery={discovery} retryProjects={retryProjects}
    connection={(agent, paused) => <AgentConnectionWorkspace key={JSON.stringify([user.code, project?.code, agent?.agent_code])}
      discovery={discovery} retryProjects={retryProjects}
      agent={agent} identityPaused={paused || projectPaused} route={route} setup={route.agentSetup} user={user} project={project} projects={visibleProjects} />}
    guide={<AgentUsageGuide route={route} project={project} />} />;
}

export function skillLibraryContextPath(route: WorkspaceRoute, view: SkillLibraryTab) {
  const path = agentWorkspacePath('skills', route);
  return path + (path.includes('?') ? '&' : '?') + 'skill_view=' + view;
}

function AgentLibraryWorkspace({ route, user }: { route: WorkspaceRoute; user: AuthUser }) {
  const requestedView = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('skill_view');
  const initialTab: SkillLibraryTab = requestedView === 'owned' || requestedView === 'shared' || requestedView === 'project' ? requestedView : 'platform';

  const projects = useQuery({ queryKey: ['projects', 'agent', user.code], queryFn: () => listProjects() });
  const teams = useQuery({ queryKey: ['teams'], queryFn: listTeams });
  const project = projects.data?.find(item => item.code === route.projectCode);
  // Only explicit team membership provides a team-library context. External project membership does not.
  const team = teams.data?.find(item => item.code === route.teamCode) ?? (!route.teamCode ? teams.data?.find(item => item.code === project?.team_code) : undefined);
  const projectIssue = route.projectCode && projects.isSuccess && !project ? t('无法访问所选项目，请切换到有权限的项目。') : undefined;
  return <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-slate-50"><section className="mx-auto max-w-[1280px] px-4 pb-8 pt-5 sm:px-6">
    <LibraryHeading route={route} />
    <SkillError error={projects.error || teams.error} />
    <SkillsWorkbench key={user.code + ':' + (route.skillCode ?? '')} initialSkillCode={route.skillCode} initialTab={initialTab} project={project} team={team} projects={projects.data} teams={teams.data} projectIssue={projectIssue}
      libraryContext={route}
      onProjectChange={(code, view) => navigateWorkspace(skillLibraryContextPath({ ...route, projectCode: code || undefined }, view))}
      onTeamChange={(code, view) => navigateWorkspace(skillLibraryContextPath({ ...route, teamCode: code || undefined }, view))} />
  </section></main>;

}
