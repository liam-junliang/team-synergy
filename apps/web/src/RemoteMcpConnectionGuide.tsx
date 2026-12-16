import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProjectSummary } from './api';
import { ApiError } from './apiError';
import { t } from './i18n';
import { createMcpConnection, listMcpConnections, revokeMcpConnection, type McpConnection, type McpRefreshFailureReason, type NewMcpConnection } from './mcpConnectionsApi';
import { getPlatformClientConfig, PLATFORM_CLIENT_CONFIG_QUERY_KEY, remoteMcpEndpoint } from './platformClientConfig';
import { ConnectionCheck, JumpToConnectionCheck, safeCode, type ConnectionTarget } from './AgentStarter';
import { agentFleetKey } from './agentNetworkApi';
import { projectReadErrors, TaskRefreshWarning } from './taskRefresh';
import { CopyCommand } from './SkillShared';
import { useLocale } from './useLocale';
import { WorkspaceDialog } from './WorkspaceDialog';
import { agentFleetWorkspacePath } from './workspaceRouting';
import { defaultMcpPermissions, McpPermissionFields } from './McpPermissionFields';

const connectionsKey = (accountCode: string) => ['remote-mcp-connections', accountCode] as const;
const connectorCheckInterval = 60_000;
const refreshFailureLabels: Record<McpRefreshFailureReason, string> = {
  idle_expired: '连接已超过闲置期限，请在 Agent 中重新授权。',
  authorization_expired: '连接授权已到期，请在 Agent 中重新授权。',
  authorization_revoked: '连接授权已被撤销。',
  access_lost: '账号或项目访问权限已变更，请核对当前权限。',
  scope_changed: '宿主请求的权限与原授权不符，请在 Agent 中重新授权。',
  refresh_token_reused: '检测到旧续期凭据被重复使用，连接已撤销。',
};

function ConnectionTime({ value, label, format }: { value?: string | null; label: (time: string) => string; format: Intl.DateTimeFormat }) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return <time dateTime={value}>{label(format.format(new Date(value)))}</time>;
}

function ConnectionToolset({ storageKey, revision }: { storageKey: string; revision: string }) {
  const [acknowledged, setAcknowledged] = useState<string | null>(null);
  useEffect(() => {
    if (acknowledged !== null) return;
    let previous: string | null = null;
    try {
      previous = localStorage.getItem(storageKey);
      if (previous === null) localStorage.setItem(storageKey, revision);
    } catch { /* The page still detects changes while it is open. */ }
    setAcknowledged(previous ?? revision);
  }, [acknowledged, revision, storageKey]);

  function acknowledge() {
    setAcknowledged(revision);
    try {
      localStorage.setItem(storageKey, revision);
    } catch { /* Keep the acknowledgement in this page if storage is disabled. */ }
  }

  return <div className="mt-2 space-y-2 text-xs text-slate-600">
    <p>{t('工具目录版本 {version}', { version: revision.slice(0, 12) })}</p>
    {acknowledged !== null && acknowledged !== revision && <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="text-amber-800">{t('工具目录已更新。若 Agent 仍显示旧工具，请在宿主刷新此连接的工具列表。')}</p>
      <button type="button" className="ui-button ui-button-secondary ui-button-compact" onClick={acknowledge}>{t('已刷新工具列表')}</button>
    </div>}
  </div>;
}

function grantState(connection: McpConnection, now: number) {
  const validUntil = Math.min(Date.parse(connection.expiresAt),
    connection.absoluteExpiresAt ? Date.parse(connection.absoluteExpiresAt) : Infinity);
  const open = !connection.revokedAt && validUntil > now;
  const failure = connection.lastRefreshFailureReason && connection.lastRefreshFailedAt
    && (!connection.lastRefreshedAt || Date.parse(connection.lastRefreshFailedAt) >= Date.parse(connection.lastRefreshedAt))
    ? refreshFailureLabels[connection.lastRefreshFailureReason] : undefined;
  const needsRefresh = connection.accessExpiresAt != null && !(Date.parse(connection.accessExpiresAt) > now);
  const status = connection.revokedAt ? '已撤销' : !open ? '已过期' : failure ? '需要重新连接'
    : needsRefresh ? connection.canRefresh ? '等待宿主续期' : '需要重新连接' : '已授权';
  return { open, status, failure };
}

// A grant can belong to another host. Only the host can prove that a read worked.
const grantHints = {
  none: '尚未看到授权记录。完成浏览器授权后，刷新连接状态。',
  other: '现有连接仅限其他项目。请为当前账号重新授权。',
  reconnect: '没有可用授权。请在 Agent 里重新连接并授权。',
  refresh: '正在等待宿主续期。尝试读取后刷新状态，仍失败时请重新授权。',
  agent: '已有分身授权。请在宿主核对分身身份和项目范围。',
  authorized: '已找到匹配的账号授权。请在实际使用的 Agent 中核对读取结果。',
} as const;

export function matchingGrantStatus(connections: McpConnection[], projectCode?: string, now = Date.now()): keyof typeof grantHints {
  const candidates = connections.filter(c => (!projectCode || c.projectCode === null || c.projectCode === projectCode));
  if (!candidates.length) return connections.length ? 'other' : 'none';
  const states = candidates.map(c => ({ agent: c.agentCode, status: grantState(c, now).status }));
  if (states.some(c => !c.agent && c.status === '已授权')) return 'authorized';
  if (states.some(c => c.status === '已授权')) return 'agent';
  return states.some(c => c.status === '等待宿主续期') ? 'refresh' : 'reconnect';
}

type BoundAgent = NonNullable<ConnectionTarget['agent']>;

function AgentScope({ agent, projects }: { agent: BoundAgent; projects?: ProjectSummary[] }) {
  const shared = agent.shared_project_codes?.map(code => {
    const name = projects?.find(project => project.code === code)?.name;
    return name ? `${name} (${code})` : code;
  });
  return <div className="rounded-lg bg-cyan-50 p-3 text-sm leading-6 text-cyan-950 [overflow-wrap:anywhere]">
    <strong>{agent.display_name} · {agent.handle} · {agent.agent_code}</strong>
    {shared && <p>{shared.length ? t('当前共享项目：{projects}', { projects: shared.join(' · ') })
      : t('此分身尚未共享给任何项目。可先核对分身身份，参与项目协作前请先共享。')}</p>}
    <p>{t('授权覆盖你有权访问且已共享给此分身的所有项目，范围随共享设置和账号权限变化。')}</p>
  </div>;
}

function validGrant(connection: McpConnection, agentCode?: string) {
  return !!connection?.code && connection.agentCode === agentCode && connection.projectCode === null
    && (connection.credentialType === undefined || connection.credentialType === 'manual') && grantState(connection, Date.now()).open;
}

export function RemoteMcpConnectionGuide({ accountCode, projects, target, onLocalSetup, identityPaused = false }: {
  target?: ConnectionTarget;
  accountCode: string;
  projects?: ProjectSummary[];
  onLocalSetup?: () => void;
  identityPaused?: boolean;
}) {
  const locale = useLocale();
  const client = useQueryClient();
  const [creating, setCreating] = useState<{ scope: string; created?: NewMcpConnection }>();
  const [deniedScope, setDeniedScope] = useState<string>();
  const [revoking, setRevoking] = useState<{ scope: string; code: string }>();
  const config = useQuery({
    queryKey: PLATFORM_CLIENT_CONFIG_QUERY_KEY, queryFn: getPlatformClientConfig, retry: false, refetchInterval: connectorCheckInterval,
  });
  const endpoint = remoteMcpEndpoint(config.data);
  const release = config.data?.remote_mcp_release;
  const list = useQuery({
    queryKey: connectionsKey(accountCode), queryFn: ({ signal }) => listMcpConnections(signal), enabled: !!accountCode && !!endpoint, retry: false,
    refetchOnWindowFocus: 'always',
    refetchInterval: connectorCheckInterval,
  });
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });

  const agent = target?.agent;
  const allConnections = Array.isArray(list.data) ? list.data : undefined;
  const connections = allConnections?.filter(connection => !agent || connection.agentCode === agent.agent_code) ?? [];
  const matching = agent && !target.project ? connections.filter(c => c.projectCode === null) : connections;
  const fleetPath = agentFleetWorkspacePath({ projectCode: target?.project?.code, agentReturnPath: target?.returnPath });
  const available = config.isSuccess && endpoint;
  const { failed, retry } = projectReadErrors([config, list]);
  const agentAvailable = !agent || (safeCode(agent.agent_code) && !agent.revoked_at && (!target.project
    || (target.project.status === 'active' && agent.shared_project_codes?.includes(target.project.code) !== false)));
  const scope = accountCode && agentAvailable && endpoint && !failed && allConnections
    ? JSON.stringify([accountCode, agent?.agent_code, endpoint]) : undefined;
  const paused = identityPaused || !config.isSuccess || !list.isSuccess || config.isPaused || list.isPaused;
  const canStart = !!scope && !paused && !creating && !revoking;
  const retryReads = () => {
    retry?.();
    if (config.isPaused && !config.isError) void config.refetch();
    if (list.isPaused && !list.isError) void list.refetch();
    if (identityPaused) {
      if (agent) void client.invalidateQueries({ queryKey: agentFleetKey(accountCode) });
      if (target?.project) void client.invalidateQueries({ queryKey: ['project', target.project.code] });
    }
  };

  // A fresh grant may be absent from the previous list until the first refresh.
  const created = creating?.created;
  const latest = created && allConnections?.find(item => item.code === created.connection.code);
  if (deniedScope && deniedScope !== scope) setDeniedScope(undefined);
  const keepDialog = creating && creating.scope === scope && (!created || validGrant(latest ?? created.connection, agent?.agent_code));
  if (creating && !keepDialog) setCreating(undefined);
  const revokeTarget = revoking && revoking.scope === scope && connections.find(item => item.code === revoking.code && grantState(item, Date.now()).open);
  if (revoking && !revokeTarget) setRevoking(undefined);
  return <div className="space-y-4">
    {identityPaused && !creating && !revoking && <TaskRefreshWarning retry={retryReads} />}
    {available && <JumpToConnectionCheck />}
    <div className={available ? 'grid items-start gap-4 lg:grid-cols-2' : undefined}>
    <section className="ui-surface p-4 sm:p-5" aria-labelledby="remote-mcp-setup-title">
      <h2 id="remote-mcp-setup-title" className="ui-section-title">1. {t('添加 Team Synergy Connector')}</h2>
      {config.isPending ? <p role="status" className="mt-4 text-sm text-slate-500">{t('正在读取平台接入配置…')}</p>
        : config.isError ? <div className="mt-4 flex flex-wrap items-center gap-3"><p role="alert" className="text-sm text-slate-700">{t('无法读取平台接入配置。')}</p><button type="button" className="ui-button ui-button-secondary" onClick={() => void config.refetch()}>{t('重试')}</button></div>
        : endpoint ? <div className="mt-4 max-w-3xl space-y-3">
          <p className="text-sm leading-6 text-slate-600">{t('推荐使用浏览器 OAuth 授权。')}{' '}{t('在 Agent 的 MCP 或 Connector 设置中选择远程 HTTP，粘贴服务地址并发起连接。')}</p>
          <CopyCommand command={endpoint} copyLabel={t('复制服务地址')} />
          {release && <p className="flex flex-wrap gap-x-3 text-xs text-slate-600">
            <span>{t('Connector 服务版本 {version}', { version: release.serviceVersion })}</span>
            {release.sourceRevision && <span title={release.sourceRevision}>{t('部署提交 {revision}', { revision: release.sourceRevision.slice(0, 12) })}</span>}
          </p>}
          <details className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
            <summary className="cursor-pointer text-sm font-semibold text-slate-900">{t('主流 Agent 宿主配置模板')}</summary>
            <p className="mt-2 text-xs leading-5 text-slate-600">{t('以下模板均基于远程 HTTP MCP 与浏览器 OAuth 授权，粘贴后按宿主提示在浏览器完成登录确认即可。')}</p>
            <div className="mt-3 space-y-3">
              <div>
                <p className="mb-1 text-xs font-semibold text-slate-800">Claude Code</p>
                <CopyCommand command={`claude mcp add --transport http teamsynergy ${endpoint}`} copyLabel={t('复制 Claude Code 命令')} />
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold text-slate-800">Codex</p>
                <CopyCommand command={`codex mcp add teamsynergy --url ${endpoint}`} copyLabel={t('复制 Codex 命令')} />
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold text-slate-800">Cursor <span className="font-normal text-slate-500">(.cursor/mcp.json)</span></p>
                <CopyCommand command={JSON.stringify({ mcpServers: { teamsynergy: { url: endpoint } } }, null, 2)} copyLabel={t('复制 Cursor 配置')} />
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold text-slate-800">Antigravity <span className="font-normal text-slate-500">(mcp_config.json)</span></p>
                <CopyCommand command={JSON.stringify({ mcpServers: { teamsynergy: {
                  serverUrl: endpoint, headers: { 'X-TSP-Harness-Kind': 'antigravity' },
                } } }, null, 2)} copyLabel={t('复制 Antigravity 配置')} />
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold text-slate-800">{t('通用远程 HTTP MCP（mcp.json）')}</p>
                <CopyCommand command={JSON.stringify({ servers: { teamsynergy: { type: 'http', url: endpoint } } }, null, 2)} copyLabel={t('复制通用配置')} />
              </div>
            </div>
          </details>
          <h2 className="ui-section-title border-t border-slate-200 pt-4">2. {t('在浏览器登录并授权')}</h2>
          {agent ? <>
            <p className="ui-help">{t('在授权页选择分身')}</p>
            <AgentScope agent={agent} projects={projects} />
          </> : <>
            <p className="text-sm leading-6 text-slate-600">{t('按 Agent 的提示打开 Team Synergy 登录页。已有登录会话时会直接进入授权页。核对账号、客户端和返回地址，按需允许任务协作或管理团队和项目。')}</p>
            <p className="ui-help">{t('只查看项目和待办时，选择账号级授权。要以独立身份协作，可在「我的 Agent」创建分身并选择共享项目。')}{' '}
              <a className="ui-next-action" href={fleetPath}>{t('我的 Agent')}</a>
            </p>
          </>}
          <p className="ui-help">{t('个人记忆读取需单独授权。连接后的会话采集仍保持关闭。')}</p>
          <details className="text-xs leading-5 text-slate-600">
            <summary className="cursor-pointer font-semibold text-cyan-800">{t('如何核对授权范围？')}</summary>
            <p className="mt-2">{t(agent ? '只能访问你有权限且已共享给它的项目。可按权限收发协作消息。' : '授权绑定你的账号，Agent 可按权限查资料、读记忆并参与多个项目。每次调用指定项目，无需绑定本机目录。')}</p>
            <p className="mt-2">{t(agent ? '授权后回到 Agent 客户端，按第 3 步核对分身身份。' : '同意后，浏览器会将授权结果返回给 Agent。可以在新会话里问「我能访问哪些 Team Synergy 项目？」来验证。')}</p>
          </details>
        </div> : <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg bg-slate-50 px-4 py-3">
          <p role="status" className="text-sm text-slate-700">{t('此站点尚未启用 HTTP Connector。')}</p>
          {onLocalSetup ? <button type="button" className="ui-button ui-button-secondary" onClick={onLocalSetup}>{t('打开本地接入')}</button>
            : <a className="ui-next-action" href={fleetPath}>{t('返回我的 Agent')}</a>}
        </div>}
    </section>

    {available && <ConnectionCheck mode="remote" {...target}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p role="status" className="ui-help">{list.isFetching || list.isPending ? t('正在读取远程连接…') : list.isError ? t('无法读取远程连接。')
          : t(grantHints[matchingGrantStatus(matching, target?.project?.code)])}</p>
        <button type="button" className="ui-next-action min-h-8" disabled={list.isFetching} onClick={() => void list.refetch()}>{t('刷新连接状态')}</button>
      </div>
    </ConnectionCheck>}
    </div>
    {available && <section className="ui-surface p-4 sm:p-5" aria-labelledby="remote-mcp-connections-title">
      <h2 id="remote-mcp-connections-title" className="ui-section-title">{t(agent ? '此分身的远程连接' : '我的远程连接')}</h2>
      <p className="mt-1 text-sm leading-6 text-slate-600">{t('查看各连接的授权范围和权限，或随时撤销授权。')}</p>
      {list.isPending ? <p role="status" className="mt-4 text-sm text-slate-500">{t('正在读取远程连接…')}</p>
        : list.isError ? <div className="mt-4 flex flex-wrap items-center gap-3"><p role="alert" className="text-sm text-slate-700">{t('无法读取远程连接。')}</p><button type="button" className="ui-button ui-button-secondary" onClick={() => void list.refetch()}>{t('重试')}</button></div>
        : connections.length ? <ul className="mt-4 divide-y divide-slate-200 border-t border-slate-200">
          {connections.map(connection => {
            const { open, status, failure } = grantState(connection, Date.now());
            const scopeLabel = connection.projectCode === null
              ? t(connection.agentCode ? '已共享给此分身的项目' : '本账号可访问的项目')
              : t('仅限项目 {project}', { project: projects?.find(item => item.code === connection.projectCode)?.name ?? connection.projectCode });
            const toolsetStorageKey = `tsp:mcp-toolset:${endpoint}:${accountCode}:${connection.code}`;
            return <li key={connection.code} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <div className="min-w-0">
                <h3 className="break-words text-sm font-semibold text-slate-900">{connection.name}</h3>
                <p className="mt-1 break-words text-xs text-slate-600">{scopeLabel}
                  {connection.agentCode && <> · {t('分身 {code}', { code: connection.agentCode })}{open && <> · {t('可收发协作消息')}</>}</>}
                  {connection.allowTaskWrite && ' · ' + t('任务协作')}
                  {connection.allowWorkspaceWrite && ' · ' + t(connection.agentCode ? '管理项目' : '管理团队和项目')}
                  {!connection.agentCode && !connection.allowTaskWrite && !connection.allowWorkspaceWrite && !connection.allowPersonalExperienceWrite && !connection.allowProjectExperienceWrite && ' · ' + t('仅查看')}
                  {connection.allowPersonalExperienceWrite && ' · ' + t('写入个人经验')}
                  {connection.allowProjectExperienceWrite && ' · ' + t('写入项目经验')}
                  {connection.allowPersonalMemory && <> · {t('含账号偏好')}</>}
                  {connection.allowPersonalPlugins && <> · {t('含个人插件清单')}</>}</p>
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600">
                  {connection.credentialType === 'manual' && <span>{t('手动凭据')}</span>}
                  {connection.canRefresh && <span>{t('支持自动续期')}</span>}
                  <ConnectionTime value={connection.expiresAt} label={(time) => connection.absoluteExpiresAt && connection.expiresAt !== connection.absoluteExpiresAt
                    ? t('闲置到期 {time}', { time }) : t('到期时间 {time}', { time })} format={dateFormat} />
                  {connection.absoluteExpiresAt !== connection.expiresAt && <ConnectionTime value={connection.absoluteExpiresAt} label={(time) => t('重新授权期限 {time}', { time })} format={dateFormat} />}
                  <ConnectionTime value={connection.lastRefreshedAt} label={(time) => t('最近续期 {time}', { time })} format={dateFormat} />
                </div>
                {failure && <p className="mt-1 text-xs text-amber-800">
                  <ConnectionTime value={connection.lastRefreshFailedAt} label={(time) => t('续期失败 {time}', { time })} format={dateFormat} />
                  {' · '}{t(failure)}
                </p>}
                {open && connection.toolsetRevision && <ConnectionToolset key={toolsetStorageKey} storageKey={toolsetStorageKey} revision={connection.toolsetRevision} />}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-slate-600">
                <span className="font-medium text-slate-700">{t(status)}</span>
                {open && <button type="button" className="ui-button ui-button-secondary ui-button-compact" disabled={!canStart}
                  onClick={() => { if (canStart && scope) setRevoking({ scope, code: connection.code }); }}
                  aria-label={t('撤销连接 {name}', { name: connection.name })}>{t('撤销连接')}</button>}
              </div>
            </li>;
          })}
        </ul> : <p className="mt-4 rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-600">{t('还没有远程连接。')}</p>}
    </section>}
    {available && agentAvailable && <details className="rounded-2xl border border-slate-200 bg-white p-5">
      <summary className="cursor-pointer text-sm font-semibold">{t('高级接入：使用授权头')}</summary>
      <p className="my-3 text-sm leading-6 text-slate-600">{t(agent
        ? '仅在可信宿主无法使用浏览器 OAuth、需要手动填写凭据时，为所选分身生成有期限的凭据。'
        : '无法发起浏览器 OAuth 且支持 Authorization 请求头时，可为当前账号生成有期限的凭据。')}</p>
      {deniedScope && <p role="alert" className="mb-3 text-sm text-rose-700">{t('账号或项目访问权限已变更，请核对当前权限。')}</p>}
      <button type="button" className="ui-button ui-button-secondary" disabled={!canStart}
        onClick={() => { if (canStart && scope) { setDeniedScope(undefined); setCreating({ scope }); } }}>{t(agent ? '为此分身手动接入' : '新建连接')}</button>
    </details>}
    {keepDialog && endpoint && <CreateRemoteMcpDialog accountCode={accountCode} endpoint={endpoint} agent={agent} projects={projects}
      paused={paused} retry={retryReads} created={created} onClose={() => setCreating(undefined)}
      onDenied={() => { setCreating(undefined); setDeniedScope(scope); }}
      onCreated={result => setCreating(current => current === creating ? { ...creating, created: result } : current)} />}
    {revokeTarget && <RevokeRemoteMcpDialog accountCode={accountCode} connection={revokeTarget}
      paused={paused} retry={retryReads} onClose={() => setRevoking(current => current === revoking ? undefined : current)} />}
  </div>;
}

function CreateRemoteMcpDialog({ accountCode, endpoint, agent, projects, created, onCreated, onDenied, paused, retry, onClose }: {
  accountCode: string;
  endpoint: string;
  agent?: BoundAgent;
  projects?: ProjectSummary[];
  created?: NewMcpConnection;
  onCreated: (result: NewMcpConnection) => void;
  onDenied: () => void;
  paused: boolean;
  retry: () => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState(defaultMcpPermissions);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<'request' | 'mismatch'>();
  const mounted = useRef(true);
  const creating = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const disabled = paused || pending || failed === 'mismatch';
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || created || !name.trim() || creating.current) return;
    creating.current = true;
    setPending(true);
    setFailed(undefined);
    try {
      // Keep the one-time token out of the query and mutation caches.
      const result = await createMcpConnection({ name: name.trim(), ...permissions, ...(agent ? { agentCode: agent.agent_code } : {}) });
      if (mounted.current) {
        if (validGrant(result?.connection, agent?.agent_code) && typeof result.token === 'string' && /^\S+$/.test(result.token)) onCreated(result);
        else setFailed('mismatch');
      }
      void client.invalidateQueries({ queryKey: connectionsKey(accountCode) });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        if (mounted.current) onDenied();
        if (agent) void client.invalidateQueries({ queryKey: agentFleetKey(accountCode) });
        void client.invalidateQueries({ queryKey: connectionsKey(accountCode) });
        return;
      }
      creating.current = false;
      if (mounted.current) setFailed('request');
    } finally {
      if (mounted.current) setPending(false);
    }
  }

  return <WorkspaceDialog id="remote-mcp-create" title={t(created ? '远程连接已授权' : '新建远程 MCP 连接')} description={t(created
    ? '凭据只显示一次。请在关闭前复制到可信宿主的连接设置，切勿粘贴到聊天或提交到仓库。'
    : agent ? '核对分身和共享范围，再为可信宿主选择必要权限。你可以随时撤销授权。'
      : '客户端以你的身份访问有权限的项目。你可以随时撤销授权。')} dismissDisabled={pending} onClose={onClose}>
    {paused && <div className="mb-3"><TaskRefreshWarning retry={retry} /></div>}
    {created ? <div className="space-y-4">
      {agent && <p className="ui-help [overflow-wrap:anywhere]">{agent.display_name} · {agent.handle} · {agent.agent_code}</p>}
      <CopyCommand command={endpoint} copyLabel={t('复制服务地址')} />
      <p className="ui-help">{t('DSH 的 Token 字段只填写原始令牌。支持自定义请求头的宿主可复制完整授权头。')}</p>
      <CopyCommand command={created.token} copyLabel={t('复制原始令牌')} />
      <CopyCommand compact command={`Authorization: Bearer ${created.token}`} copyLabel={t('复制授权头')} />
      <p className="ui-help">{t('保存宿主设置后，返回接入页按提示验证连接。')}</p>
      <div className="flex justify-end"><button type="button" className="ui-button ui-button-primary" onClick={onClose}>{t('完成')}</button></div>
    </div> : <form className="space-y-4" onSubmit={event => void submit(event)}>
      {agent && <AgentScope agent={agent} projects={projects} />}
      <label className="ui-field-label block">{t('连接名称')}
        <input autoFocus required maxLength={100} className="form-control mt-2" value={name} onChange={event => setName(event.target.value)} disabled={disabled} />
      </label>
      <McpPermissionFields agentBound={!!agent} permissions={permissions} onChange={setPermissions} disabled={disabled} />
      {failed && <p role="alert" className="text-sm text-rose-700">{t(failed === 'mismatch'
        ? '无法核对返回的连接，凭据未显示。请关闭弹窗，检查并撤销异常连接。'
        : '未能创建远程连接，请检查账号后重试。')}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="ui-button ui-button-secondary" disabled={pending} onClick={onClose}>{t('取消')}</button>
        <button type="submit" className="ui-button ui-button-primary" disabled={disabled || !name.trim()}>{t(pending ? '正在授权…' : agent ? '生成分身凭据' : '确认授权')}</button>
      </div>
    </form>}
  </WorkspaceDialog>;
}

function RevokeRemoteMcpDialog({ accountCode, connection, paused, retry, onClose }: {
  accountCode: string;
  connection: McpConnection;
  paused: boolean;
  retry: () => void;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const submitting = useRef(false);
  const revoke = useMutation({
    mutationFn: () => revokeMcpConnection(connection.code),
    onError: () => { submitting.current = false; },
    onSuccess: () => {
      onClose();
      void client.invalidateQueries({ queryKey: connectionsKey(accountCode) });
    },
  });
  function confirmRevoke() {
    if (paused || revoke.isPending || submitting.current) return;
    submitting.current = true;
    revoke.mutate();
  }
  return <WorkspaceDialog id="remote-mcp-revoke" title={t('撤销连接')} description={t('撤销后，客户端将无法继续使用 {name} 的授权。', { name: connection.name })} dismissDisabled={revoke.isPending} onClose={onClose}>
    {paused && <div className="mb-3"><TaskRefreshWarning retry={retry} /></div>}
    {revoke.isError && <p role="alert" className="mb-3 text-sm text-rose-700">{t('未能撤销远程连接，请重试。')}</p>}
    <div className="flex justify-end gap-2">
      <button type="button" className="ui-button ui-button-secondary" disabled={revoke.isPending} onClick={onClose}>{t('取消')}</button>
      <button type="button" className="ui-button ui-button-danger" disabled={paused || revoke.isPending} onClick={confirmRevoke}>{t(revoke.isPending ? '正在撤销…' : '确认撤销连接')}</button>
    </div>
  </WorkspaceDialog>;
}
