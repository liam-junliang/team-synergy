import { useState, type ReactNode, type Ref } from 'react';
import { currentPrincipalCode, type ProjectSummary } from './api';
import type { RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import { t, type Locale } from './i18n';
import { useLocale } from './useLocale';
import { CopyCommand } from './SkillShared';
import { agentCollabWorkspacePath, agentFleetWorkspacePath, safeAgentReturnPath, type AgentGoal } from './workspaceRouting';

export type StarterMode = 'remote' | 'local';
type StarterGoal = AgentGoal | 'agents';
interface StarterInput {
  userCode?: string;
  projectCode?: string;
  taskCode?: string;
  agentCode?: string;
  mode: StarterMode;
  goal?: StarterGoal;
}

// Pasted commands contain identifiers only. Never include a URL query, project text, messages or credentials.
export function safeCode(code?: string) {
  return typeof code === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(code) ? code : undefined;
}

export function LocalProjectBinding({ projectCode, children }: { projectCode: string; children?: ReactNode }) {
  if (!safeCode(projectCode)) return null;
  return <div className="space-y-2 text-xs">
    <p className="ui-help">{t('登录 CLI 后，在项目目录核对平台地址和项目编码。一致时可跳过绑定。')} {children}</p>
    <CopyCommand command="tsp project current" />
    <p className="ui-help">{t('仅在提示未找到绑定时执行下一条命令。若已绑定其他项目，请换到独立目录。')}</p>
    <CopyCommand command={`tsp project bind ${projectCode}`} />
  </div>;
}

// Only a platform ID from this Web session is safe to include. The CLI can
// use a device override while local tools still require the signed-in profile.
export function checkAccount(locale: Locale, field: 'userCode' | 'user_code' | 'account.userCode', userCode?: string) {
  const code = safeCode(userCode);
  if (!code) return locale === 'en-US'
    ? `Stop and ask me to confirm ${field} before any further read.`
    : `先停止，等我确认 ${field} 后再读取其他信息。`;
  return locale === 'en-US'
    ? `Check ${field} = ${code}. If missing or different, stop and ask me to switch accounts.`
    : `核对 ${field} = ${code}。缺失或不一致就停止，请我切换账号。`;
}

export function readAllContent(locale: Locale) {
  return locale === 'en-US'
    ? 'For partial results, repeat the same tool and arguments with next_cursor as content_cursor until next_cursor is null. Join content_json chunks in order before parsing. Restart if the version changes.'
    : '若 partial 为真，保持工具和其余参数不变，将 next_cursor 传给 content_cursor，直到 next_cursor 为空。按顺序拼接 content_json 后再解析。版本变化时从头读取。';
}

export function localCollaborationCheck(locale: Locale, sender?: string, project?: string, recipient?: string) {
  const en = locale === 'en-US';
  if (!safeCode(sender) || (project !== undefined && !safeCode(project)) ||
    (recipient !== undefined && (!safeCode(recipient) || sender === recipient))) {
    return en ? 'Stop and ask me to verify the agent and project codes.' : '请停止，等我核对分身和项目编码。';
  }
  return [
    en ? `Read-only check. In the local MCP initialize instructions, verify agent ${sender}.`
      : `仅做只读核对。在本机 MCP 的 initialize 返回说明中确认分身编码为 ${sender}。`,
    en ? 'Check tools/list. If identity or scope is missing or different, stop and ask me to check the host.'
      : '检查 tools/list。身份或范围缺失、不符时立即停止，请我核对客户端。',
    ...(project ? [
      en ? `Verify the project is ${project}. Only use the directory tool.` : `确认项目编码为 ${project}，只调用分身目录工具。`,
      'list_project_agents ' + JSON.stringify({ projectCode: project }),
      en ? 'If has_more is true, pass next_cursor as cursor for the same project.' : '若 has_more 为真，保持项目不变，将 next_cursor 作为 cursor 继续读取。',
      recipient ? en ? `Confirm both the sender and recipient ${recipient} appear in this project.`
        : `确认发起方和目标分身 ${recipient} 都在当前项目中。` : en ? 'List the visible agents.' : '列出可见分身。',
    ] : [
      en ? 'Verify this session has no default or locked project. Do not call any business tool.'
        : '确认会话没有默认或固定项目，不调用任何业务工具。',
      ...(recipient ? [en ? `Ask me to confirm in the web app that ${recipient} is another agent on my account.`
        : `请我在网页上确认 ${recipient} 是本账号的另一个分身。`] : []),
    ]),
    en ? 'Report whether this host is read-only. Do not send messages, claim inbox items or write anything.'
      : '说明当前客户端是否为只读模式。不要发送消息、领取收件或执行写入。',
  ].join('\n');
}

export function agentStarterPrompt(locale: Locale, input: StarterInput): string {
  const projectCode = safeCode(input.projectCode);
  const taskCode = projectCode && safeCode(input.taskCode);
  const local = input.mode === 'local';
  const english = locale === 'en-US';
  const context = JSON.stringify(projectCode ? { projectCode } : {});
  if (local && input.goal === 'agents') return localCollaborationCheck(locale, input.agentCode, input.projectCode);
  const checkAgent = input.goal === 'agents';
  if ((input.projectCode !== undefined && !projectCode) || (input.taskCode !== undefined && !taskCode)) {
    return english ? 'Stop and ask me to confirm the project and task codes.' : '请停止，等我确认项目和任务编码。';
  }
  const lines = [
    checkAgent
      ? english ? 'Use Team Synergy in read-only mode. Verify my account and agent identity.' : '请只读使用 Team Synergy。先核对登录账号和分身身份。'
      : english ? 'Use Team Synergy in read-only mode. Check the signed-in account and project access first.'
        : '请只读使用 Team Synergy。先核对登录账号和项目访问权限。',
    local ? 'tsp auth whoami' : 'get_connection_context ' + context,
    checkAccount(locale, local ? 'user_code' : 'userCode', input.userCode),
  ];
  if (local && projectCode && input.goal !== 'tools') {
    lines.push('tsp tools call get_connection_context', checkAccount(locale, 'account.userCode', input.userCode));
  }
  if (checkAgent) {
    const target = safeCode(input.agentCode);
    if (!target) {
      lines.push(english ? 'Stop and ask me to check the agent and project.' : '请停止，等我核对分身和项目。');
    } else if (projectCode) {
      lines.push(english ? `Check for agentCode = ${target} and projectCode = ${projectCode}. If either is missing or different, stop and ask me to reconnect.`
        : `核对 agentCode = ${target} 和 projectCode = ${projectCode}。任一编码缺失或不一致时停止，请我重新连接。`,
        'list_project_agents ' + context,
        english ? 'If has_more is true, pass next_cursor as cursor for the same project. List the visible agents. Do not send messages or claim inbox items.'
          : '若 has_more 为真，保持项目不变，将 next_cursor 作为 cursor 继续读取。列出可见分身，不要发消息或领取留言。');
    } else {
      lines.push(english ? `Check for agentCode = ${target}, connectionScope = account and collaboration.privateChat = true. If anything is missing or different, stop and ask me to reconnect.`
        : `核对 agentCode = ${target}、connectionScope = account 和 collaboration.privateChat = true。任一项缺失或不一致就停止，请我重新连接。`,
        english ? 'Report the account and identity only. Private conversations need a different agent on this account, visibility = private and no project. Do not send messages or claim inbox items.'
          : '只报告账号与分身身份。私聊对象须为本账号的另一个分身，使用 visibility = private 并省略项目。不要发消息或领取留言。');
    }
    return lines.join('\n');
  }
  if (!projectCode) {
    lines.push(local ? 'tsp project list' : 'list_projects {}',
      ...(local ? [] : [english ? 'Read remaining pages using nextOffset as offset.' : '若有下一页，将 nextOffset 作为 offset 继续读取。']),
      english ? 'Show the available teams, project names and codes. Stop so I can choose a project.'
        : '列出可访问的团队、项目名和项目编码，停下来等我选择项目。',
      english ? 'If there are no accessible projects, point me to Teams & projects to create or join one. Do not create anything.'
        : '若列表为空，请提示我在网页「团队与项目」新建项目，或请项目负责人添加我的账号。不要替我创建。');
  } else if (input.goal === 'materials') {
    lines.push(local ? `tsp docs index --project ${projectCode} --limit 10`
      : 'list_project_materials ' + JSON.stringify({ projectCode, limit: 10 }),
    english ? `Use nextOffset as ${local ? '--offset' : 'offset'} to find the overview, requirements and testing guide. Cite paths and revisions. Mark anything not checked if pages remain.`
      : `把 nextOffset 作为 ${local ? '--offset' : 'offset'} 继续查找项目说明、需求和测试指南。标明资料路径与版本。未查完时标为“尚未核对”。`);
  } else if (input.goal === 'tools') {
    if (local) lines.push('tsp project list',
      english ? `Confirm that project ${projectCode} is listed. Local tool definitions do not prove access.`
        : `确认可访问的项目中包含 ${projectCode}。本地仅提供工具定义，权限以项目为准。`);
    lines.push(local ? 'tsp tools search get_project_delivery_brief --access read --schema'
      : 'search_tools ' + JSON.stringify({ projectCode, query: 'get_project_delivery_brief', access: 'read', includeSchema: true }),
    english ? 'Explain how to request a delivery brief using the returned schema. Check project access before calling the tool.'
      : '依据返回的参数说明，告诉我如何查询交付进展。调用前先核对项目权限。');
  } else {
    lines.push(local ? `tsp tools call get_project_delivery_brief --project ${projectCode}`
      : 'get_project_delivery_brief ' + context);
    if (taskCode) {
      const task = JSON.stringify({ projectCode, task_code: taskCode });
      lines.push(...(local ? [`tsp task status ${taskCode}`, `tsp task workflow ${taskCode}`] : ['get_task ' + task, 'get_task_workflow ' + task]),
        ...(local ? [] : [readAllContent(locale)]),
        english ? 'Check that this task belongs to this project. Summarize its state, acceptance criteria, missing evidence and who can act next.'
          : '核对任务所属项目，概括当前状态、验收标准、缺少的证据和下一步由谁处理。');
    } else {
      lines.push(english ? 'Summarize project progress, my assignments, reviews and tasks to coordinate. Recommend one next step with a task code if available.'
        : '说明项目进度和我的执行、验收与管理待办。推荐下一步，有具体任务时附上任务编码。');
    }
  }
  lines.push(english ? 'Stop if the identity or project differs, or a tool or permission is missing. Explain how to reconnect. Do not modify anything or run tasks.'
    : '身份或项目不符、工具缺失或权限不足时请停止并说明如何恢复连接。不要写入、领取或执行任务。');
  return lines.join('\n');
}

export function AgentChannelChoice({ selected, onChange, localLabel, recommended, ref }: {
  selected: StarterMode; onChange: (mode: StarterMode) => void; localLabel?: string;
  recommended?: boolean; ref?: Ref<HTMLDivElement>;
}) {
  const remoteLabel = recommended ? t('HTTP Connector（推荐）') : 'HTTP Connector';
  return <div ref={ref} role="group" aria-label={t('Agent 接入方式')} className={recommended ? 'ui-segmented border border-slate-200' : 'ui-segmented'}>
    {(['remote', 'local'] as const).map(value => <button type="button" key={value} value={value}
      className={recommended ? 'ui-segmented-item min-h-9' : 'ui-segmented-item'}
      aria-pressed={selected === value} onClick={() => onChange(value)}>{value === 'remote' ? remoteLabel : localLabel ?? t('本地 CLI')}</button>)}
  </div>;
}

export function AgentStarter({ projectCode, taskCode, agentCode, mode, returnPath, goal = 'delivery', onGoalChange }: {
  projectCode?: string; taskCode?: string; agentCode?: string; mode?: StarterMode; returnPath?: string; goal?: StarterGoal; onGoalChange?: (goal: AgentGoal) => void;
}) {
  const locale = useLocale();
  const [selected, setSelected] = useState<StarterMode>('remote');
  const [localGoal, setLocalGoal] = useState(goal);
  const choice = onGoalChange ? goal : localGoal;
  const channel = mode ?? selected;
  const discover = !safeCode(projectCode);
  const options = !taskCode && !discover && goal !== 'agents';
  return <div className="min-w-0 space-y-3">
    {(!mode || options) && <div className="flex flex-wrap items-center gap-2">
      {!mode && <AgentChannelChoice selected={selected} onChange={setSelected} />}
      {options && <select value={choice} aria-label={t('让 Agent 做什么')} onChange={event => (onGoalChange ?? setLocalGoal)(event.target.value as AgentGoal)} className="form-control form-control-compact max-w-full">
        <option value="delivery">{t('梳理我的待办')}</option>
        <option value="materials">{t('查找项目资料')}</option>
        <option value="tools">{t('查工具和参数')}</option>
      </select>}
    </div>}
    <p className="ui-help">{t(goal === 'agents' && channel === 'local' ? '请在本机分身所在的客户端核对。先在终端确认账号，再把以下只读指令交给分身。'
      : goal === 'agents' && discover ? '粘贴到已连接的 Agent 对话中。核对账号、分身编码和连接范围，无需选择项目。'
      : discover ? '粘贴到已连接的 Agent 对话中。确认返回的账号和项目，再选择要进入的项目。'
        : '把这段指令粘贴到已连接的 Agent 对话中。先核对返回的项目编码，再决定下一步。')}</p>
    <CopyCommand command={agentStarterPrompt(locale, { userCode: currentPrincipalCode(), projectCode, taskCode, agentCode, mode: channel, goal: options ? choice : goal })} copyLabel={t('复制给 Agent')} />
    {!mode && <a className="ui-next-action" href={agentFleetWorkspacePath({ projectCode, agentReturnPath: returnPath }, {
      drawer: 'connect', setup: channel === 'local' ? 'local' : undefined, goal: options && choice !== 'agents' ? choice : undefined,
    })}>
      {t('还没接入？查看连接步骤')} <span aria-hidden="true">→</span>
    </a>}
  </div>;
}

export type ProjectDiscovery = 'pending' | 'failed' | 'empty' | 'available';

export function ProjectStart({ state, retry }: { state: ProjectDiscovery; retry?: () => void }) {
  if (state === 'pending') return <span role="status">{t('正在加载项目…')}</span>;
  if (state === 'failed') return <span role="alert">{t('暂时无法读取项目列表。')}{' '}
    {retry && <button type="button" className="ui-next-action" onClick={retry}>{t('重试')}</button>}</span>;
  if (state === 'empty') return <span>
    {t('还没有可访问的项目')} · <a className="ui-next-action" href="/teams">{t('创建或加入项目')}</a>
    <span className="mt-1 block">{t('可以自己创建团队和项目，或请负责人添加你的账号。接入后仍可先核对身份。')}</span>
  </span>;
  return <span>{t('先选定一个项目，再让 Agent 读取这个项目的待办。')}</span>;
}

export interface ConnectionTarget {
  noProjects?: boolean;
  project?: ProjectSummary;
  agent?: Pick<RegisteredAgentSummary, 'agent_code' | 'display_name' | 'handle'> &
    Partial<Pick<RegisteredAgentSummary, 'shared_project_codes' | 'revoked_at' | 'harness_kind' | 'executors' | 'executor_managed'>>;
  taskCode?: string;
  returnPath?: string;
  account?: string;
  goal?: AgentGoal;
  onGoalChange?: (goal: AgentGoal) => void;
  onChooseProject?: () => void;
}

export function JumpToConnectionCheck() {
  return <button type="button" className="ui-next-action min-h-9 lg:hidden" onClick={() => {
    const check = document.getElementById('connection-check');
    check?.scrollIntoView({ block: 'start' });
    check?.focus({ preventScroll: true });
  }}>{t('已接入？直接验证')} <span aria-hidden="true">↓</span></button>;
}

export function ConnectionCheck({ mode, account, noProjects, agent, project, taskCode, returnPath, goal, onGoalChange, onChooseProject, children }: ConnectionTarget & {
  mode: StarterMode; children?: ReactNode;
}) {
  const code = project?.status === 'active' ? safeCode(project.code) : undefined;
  const target = agent
    ? code ? agentCollabWorkspacePath({ projectCode: code, agentReturnPath: returnPath }) : agentCollabWorkspacePath({}, { scope: 'private' })
    : safeAgentReturnPath(code ? returnPath : undefined, code);
  return <section id="connection-check" tabIndex={-1} className="ui-surface scroll-mt-3 space-y-3 focus-visible:outline-cyan-600 p-4 sm:p-5">
    <h2 className="ui-section-title">{!(mode === 'local' && agent && code) && '3. '}{t('回到 Agent 做一次只读验证')}</h2>
    <div className="space-y-1 rounded-lg bg-slate-50 px-3 py-2 text-sm leading-5 text-slate-700 [overflow-wrap:anywhere]">
      {account && <p><span className="ui-field-label inline">{t('核对账号')}</span> @{account}</p>}
      {agent && <p><span className="ui-field-label inline">{t('核对分身编码')}</span> <code>{agent.agent_code}</code></p>}
      {agent && !code ? <p>{t('内部对话仅限本账号的两个分身，无需指定项目。')}</p> :
        <p><span className="ui-field-label inline">{t('当前项目')}</span> {code ? <>{project?.name} · <code>{code}</code></> : t('尚未选择项目')}</p>}
    </div>
    {children}
    <AgentStarter mode={mode} projectCode={code} taskCode={taskCode} agentCode={agent?.agent_code}
      goal={agent ? 'agents' : taskCode ? 'delivery' : goal} onGoalChange={onGoalChange} />
    {mode === 'local' && taskCode && <details className="text-sm">
      <summary className="cursor-pointer font-semibold">{t('确认任务后，如何在本机领取？')}</summary>
      <p className="ui-help my-2">{t('先核对执行人、验收标准和仓库。新建工作树用 claim，已有工作树用 attach。下列命令仅查看参数。')}</p>
      <CopyCommand command={'tsp task claim --help\ntsp task attach --help'} />
    </details>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      {noProjects && !code && !agent ? <a className="ui-button ui-button-secondary" href="/teams">{t('创建或加入项目')}</a>
        : !code && !agent && onChooseProject
        ? <button type="button" onClick={onChooseProject} className="ui-button ui-button-secondary">{t('选择项目')} <span aria-hidden="true">↑</span></button>
        : <a href={target} className="ui-button ui-button-secondary">{t(agent ? code ? '打开项目协作' : '打开内部对话' : !code ? '选择项目' : taskCode ? '核对后返回任务' : '返回工作区')} <span aria-hidden="true">→</span></a>}
      {mode === 'local' && <a href="/account" className="ui-next-action">{t('前往个人设置')}</a>}
    </div>
  </section>;
}
