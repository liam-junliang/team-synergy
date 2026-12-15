import { useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { ProjectSharedAgentCard, RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { agentCollabKey, agentFleetKey, listProjectAgents, listRegisteredAgents } from './agentNetworkApi';
import { ownPortrait } from './agentPortrait';
import { agentInboundPolicyLabels } from './AgentRegistrationFields';
import { listMcpConnections, type McpConnection } from './mcpConnectionsApi';
import { matchingGrantStatus } from './RemoteMcpConnectionGuide';
import { CopyCommand } from './SkillShared';
import { WorkspaceDialog } from './WorkspaceDialog';
import { agentFleetWorkspacePath, type AgentWorkspaceContext } from './workspaceRouting';
import { getLocale, t } from './i18n';
import { AgentChannelChoice, checkAccount, localCollaborationCheck, type StarterMode } from './AgentStarter';
import { useLocale } from './useLocale';

type DirectoryProps = { userCode: string; context: AgentWorkspaceContext };
type Card = ProjectSharedAgentCard | RegisteredAgentSummary;

export function CollabDirectoryAction({ userCode, context }: DirectoryProps) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="collab-cta" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
        <circle cx="9" cy="8" r="3.5" /><path d="M2.5 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1M19 8v6m-3-3h6" />
      </svg>
      {t(context.projectCode ? '查找协作分身' : '查找我的分身')}
    </button>
    {open && <CollabAgentDirectory userCode={userCode} context={context} onClose={() => setOpen(false)} />}
  </>;
}

// Only fixed instructions and platform-issued IDs go into the clipboard.
export function collaborationCheck(sender: string, recipient: string, projectCode?: string, userCode?: string) {
  if (!isPublicCode(sender) || !isPublicCode(recipient) || sender === recipient
    || (projectCode !== undefined && !isPublicCode(projectCode))) return;
  const context = JSON.stringify(projectCode ? { projectCode } : {});
  return [
    'get_connection_context ' + context,
    checkAccount(getLocale(), 'userCode', userCode),
    t('确认连接返回 agentCode = {sender}。缺失或不匹配时立即停止，请我重新连接。', { sender }),
    ...(projectCode ? [
      t('核对 projectCode = {project}，不一致或无权访问时停止。', { project: projectCode }),
      'list_project_agents ' + context,
      t('若有 next_cursor，保持项目不变，将它作为 cursor 继续读取，直到找到双方或没有下一页。'),
      t('确认当前分身和目标分身 {recipient} 都已共享到此项目，且不是同一分身。否则停止。', { recipient }),
    ] : [
      t('核对 connectionScope = account 和 collaboration.privateChat = true。任一项不符就停止。'),
      t('此接口只能核对发起方。请我在网页上确认目标分身 {recipient} 是本账号下的另一个分身。', { recipient }),
    ]),
    t('只报告核对结果。不要向自己咨询，不发送消息、不领取任务或收件、不自动采纳结论，也不执行任何写入。'),
  ].join('\n');
}

function validCard(agent: Card) {
  return isPublicCode(agent?.agent_code) && [agent.owner_user_code, agent.owner_account, agent.owner_display_name, agent.handle, agent.display_name]
    .every(value => typeof value === 'string' && value.trim())
    && typeof agent.inbound_policy === 'string' && Object.hasOwn(agentInboundPolicyLabels, agent.inbound_policy) && typeof agent.online === 'boolean';
}

function AgentIdentity({ agent, avatar }: { agent: Card; avatar?: string }) {
  // Project cards already carry the rule for the viewer. The private directory uses owner summaries.
  const policy = 'same_account_inbound_policy' in agent ? agent.same_account_inbound_policy ?? agent.inbound_policy : agent.inbound_policy;
  return <div id={`collab-identity-${agent.agent_code}`} className="collab-directory-identity">
    <span aria-hidden="true">{avatar
      ? <img alt="" src={avatar} width="48" height="48" />
      : Array.from(agent.display_name.trim())[0]}</span>
    <div>
      <p><strong className="text-slate-900">{agent.display_name}</strong> <span className="text-slate-600">{agent.handle}</span></p>
      <p className="text-xs text-slate-600">{t('所有者')} · {agent.owner_display_name} @{agent.owner_account}</p>
      <code className="block text-xs text-slate-600">{agent.agent_code}</code>
      <p className="text-xs leading-5 text-slate-600">
        <span className={agent.online ? 'font-medium text-emerald-700' : ''}>{t(agent.online ? '在线' : '离线')}</span>
        {' · '}{t(agentInboundPolicyLabels[policy])}
      </p>
    </div>
  </div>;
}

const directoryPolicy = {
  gcTime: 0, staleTime: 60_000, retry: false, refetchOnWindowFocus: true,
  refetchIntervalInBackground: false,
  refetchInterval: ({ state }: { state: { status: string } }) => state.status === 'success' ? 45_000 : false,
} as const;

export function CollabAgentDirectory({ userCode, context, onClose }: DirectoryProps & { onClose: () => void }) {
  useLocale();
  const { projectCode } = context;
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const [choice, setChoice] = useState('');
  const [selection, setSelection] = useState<{ sender: string; recipient: string; mode: StarterMode }>();
  const fleet = useQuery({
    ...directoryPolicy, queryKey: [...agentFleetKey(userCode), projectCode],
    queryFn: ({ signal }) => listRegisteredAgents(projectCode, signal),
  });
  const directory = useQuery({
    ...directoryPolicy, queryKey: [...agentCollabKey(userCode), 'directory', projectCode, cursor],
    queryFn: projectCode ? ({ signal }) => listProjectAgents(projectCode, cursor, signal) : skipToken,
  });
  const owned = (Array.isArray(fleet.data) ? fleet.data : []).filter(agent =>
    validCard(agent) && agent.owner_user_code === userCode && agent.revoked_at === null);
  const mine = projectCode ? owned.filter(agent => agent.shared_in_current_project === true
    && Array.isArray(agent.shared_project_codes) && agent.shared_project_codes.includes(projectCode)) : owned;
  // The binding count may include credentials for another project. Private
  // consultations require account scope even when a project tab is open.
  const bound = new Set(mine.filter(agent => agent.bound_grant_count > 0).map(agent => agent.agent_code));
  const eligible = (grant: McpConnection, now?: number) => grant?.agentCode && bound.has(grant.agentCode)
    && (grant.projectCode === null || (projectCode !== undefined && grant.projectCode === projectCode))
    && matchingGrantStatus([grant], projectCode, now) === 'agent';
  const grants = useQuery({
    ...directoryPolicy, queryKey: ['remote-mcp-connections', userCode],
    queryFn: ({ signal }) => listMcpConnections(signal), enabled: bound.size > 0,
    staleTime: ({ state: { data, dataUpdatedAt } }) => {
      let ttl: number = directoryPolicy.staleTime;
      for (const grant of Array.isArray(data) ? data : []) {
        if (!eligible(grant, dataUpdatedAt)) continue;
        for (const expiry of [grant.expiresAt, grant.absoluteExpiresAt, grant.accessExpiresAt]) {
          if (expiry) ttl = Math.min(ttl, Date.parse(expiry) - dataUpdatedAt);
        }
      }
      return ttl;
    },
  });
  const authorized = new Set((Array.isArray(grants.data) ? grants.data : []).filter(grant => eligible(grant)).map(grant => grant.agentCode));
  // A live derived session suggests where to verify the agent. It does not establish which client or project it uses.
  const local = new Set(mine.filter(agent => agent.active_session_count > 0).map(agent => agent.agent_code));
  const senders = mine.filter(agent => authorized.has(agent.agent_code) || local.has(agent.agent_code));
  const sender = senders.find(agent => agent.agent_code === choice) ?? (senders.length === 1 ? senders[0] : undefined);
  const reads = [fleet, ...(projectCode ? [directory] : []), ...(bound.size ? [grants] : [])];
  const next = directory.data?.next_cursor;
  const failed = reads.some(read => read.isError || read.isPaused) || (next && pages.includes(next))
    || (fleet.isSuccess && !Array.isArray(fleet.data)) || (bound.size > 0 && grants.isSuccess && !Array.isArray(grants.data));
  // A refresh in the foreground can retain a fresh selection. Once stale,
  // a successful retry must never bring the previous selection back.
  const loading = reads.some(read => read.isPending || (read.isFetching && read.isStale));
  const expired = reads.some(read => read.isStale);
  const rows = projectCode ? directory.data?.agents.filter(agent => validCard(agent)
    && (agent.owner_user_code !== userCode || mine.some(item => item.agent_code === agent.agent_code))) ?? [] : mine;
  const avatars = new Map(mine.map(agent => [agent.agent_code, ownPortrait(agent, userCode)]));
  const target = selection && sender?.agent_code === selection.sender
    ? rows.find(row => row.agent_code === selection.recipient) : undefined;
  const mode = selection?.mode;
  const localAvailable = sender && local.has(sender.agent_code);
  const remoteAvailable = sender && authorized.has(sender.agent_code);
  const prompt = target && sender && (mode === 'local'
    ? localAvailable && localCollaborationCheck(getLocale(), sender.agent_code, projectCode, target.agent_code)
    : remoteAvailable && collaborationCheck(sender.agent_code, target.agent_code, projectCode, userCode));
  if (selection && (failed || loading || expired || !prompt)) setSelection(undefined);
  const fleetPath = agentFleetWorkspacePath(context);
  const retry = () => reads.forEach(read => void read.refetch());
  const needPeer = sender && !cursor && !next && rows.length === 1 && rows[0].agent_code === sender.agent_code;
  const senderHint = !owned.length
    ? t(projectCode ? '请先创建或绑定自己的分身，接入 MCP 并共享到当前项目。' : '请先创建或绑定自己的分身，再以账号范围接入 MCP。')
    : !mine.length ? t('在我的 Agent 中选择一个分身，勾选“共享给当前项目”。')
      : t(projectCode ? '当前项目没有可用的分身连接。请连接已共享的分身，或重新授权。'
        : '私聊需要账号范围的分身连接。请连接下方分身，或重新授权。');
  return <WorkspaceDialog id="collab-agent-directory" size="wide" title={t(projectCode ? '项目协作分身' : '我的分身')}
    description={t(projectCode ? '这里只显示当前项目可见的分身。核对身份不会发送消息。' : '私下咨询只能选择你账号下的另一个分身。')}
    onClose={onClose}>
    {failed || (expired && !loading) ? <div className="space-y-3">
      <p role="alert" className="text-sm text-slate-700">{t(failed ? '无法读取分身目录，请检查权限后重试。' : '分身目录已过期，请重新读取。')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="ui-button ui-button-secondary" onClick={retry}>{t('重试')}</button>
        {cursor && <button type="button" className="ui-next-action" onClick={() => setPages([])}>{t('返回第一页')}</button>}
      </div>
    </div> : loading ? <p role="status" className="ui-help">{t('正在读取 Agent 分身…')}</p>
      : target && prompt ? <div className="space-y-4">
        <button type="button" className="ui-next-action" onClick={() => setSelection(undefined)}>← {t('返回分身列表')}</button>
        <div className="collab-directory-target"><AgentIdentity agent={target} avatar={avatars.get(target.agent_code)} /></div>
        {localAvailable && remoteAvailable && selection && <AgentChannelChoice selected={selection.mode}
          localLabel={t('本机分身')} onChange={mode => setSelection({ ...selection, mode })} />}
        <p className="ui-help">{t('把核对提示交给已连接的分身，确认结果后再决定是否咨询。')}</p>
        <CopyCommand command={prompt} copyLabel={t('复制核对提示')} />
        <p className="ui-help">{t(projectCode
          ? '核对通过后，如需咨询，请在发起方的客户端确认后向所选分身发送一条只读问题。会话对项目成员可见，本页不会代发。'
          : '核对通过后，如需咨询，请在发起方的客户端确认后向自己的另一个分身发送一条只读问题。会话仅你可见，本页不会代发。')}</p>
      </div> : <div className="space-y-4">
        {senders.length ? <label className="ui-field-label block">{t('发起咨询的分身')}
          <select className="form-control mt-1 w-full" value={sender?.agent_code ?? ''} onChange={event => setChoice(event.target.value)}>
            {!sender && <option value="">{t('选择分身')}</option>}
            {senders.map(agent => <option key={agent.agent_code} value={agent.agent_code}>{agent.display_name} · {agent.handle} · {agent.agent_code}</option>)}
          </select>
        </label> : <p className="collab-directory-hint">
          {senderHint}{' '}
          <a className="ui-next-action" href={fleetPath}>{t('我的 Agent')}</a>
        </p>}
        {localAvailable && <p className="ui-help">{t('检测到本机会话。请在使用的客户端核对分身和范围。只读模式仅可查看目录。')}</p>}
        {needPeer && <p className="ui-help">{t(projectCode
          ? '这里只有你选中的分身。请其他成员共享分身，或从我的 Agent 共享另一个分身。'
          : '还需要另一个分身。')}{' '}
          <a className="ui-next-action" href={fleetPath}>{t('我的 Agent')}</a></p>}
        {rows.length ? <ul className="collab-directory-list">
          {rows.map(agent => <li key={agent.agent_code} className="collab-directory-row">
            <AgentIdentity agent={agent} avatar={avatars.get(agent.agent_code)} />
            <div className="flex flex-wrap items-center gap-2">
              {agent.owner_user_code === userCode && <a className="ui-next-action" aria-describedby={`collab-identity-${agent.agent_code}`} href={agentFleetWorkspacePath(context, {
                drawer: 'connect', agentCode: agent.agent_code,
                setup: local.has(agent.agent_code) && !authorized.has(agent.agent_code) ? 'local' : undefined,
              })}>{t(authorized.has(agent.agent_code) ? '查看分身连接' : local.has(agent.agent_code) ? '核对本机分身' : '连接此分身')}</a>}
              {sender && sender.agent_code !== agent.agent_code &&
                <button type="button" className="ui-button ui-button-secondary ui-button-compact" aria-describedby={`collab-identity-${agent.agent_code}`}
                  onClick={() => setSelection({ sender: sender.agent_code, recipient: agent.agent_code, mode: remoteAvailable ? 'remote' : 'local' })}>{t('核对身份')}</button>}
            </div>
          </li>)}
        </ul> : projectCode && <p role="status" className="ui-help">{t('当前项目还没有可见的分身。')}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button type="button" className="ui-next-action" onClick={retry}
            disabled={reads.some(read => read.isFetching)}>{t('刷新目录')}</button>
          {(cursor || next) && <>
          <button type="button" className="ui-button ui-button-secondary" disabled={!cursor} onClick={() => setPages(pages.slice(0, -1))}>{t('上一页')}</button>
          <span className="ui-help">{t('第 {page} 页', { page: pages.length + 1 })}</span>
          <button type="button" className="ui-button ui-button-secondary" disabled={!next} onClick={() => next && setPages([...pages, next])}>{t('下一页')}</button>
          </>}
        </div>
      </div>}
  </WorkspaceDialog>;
}
