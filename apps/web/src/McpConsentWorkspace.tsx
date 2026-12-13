import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { AgentRegistrationFields, agentFieldClass, readAgentRegistration } from './AgentRegistrationFields';
import type { AuthUser } from './api';
import { ApiError } from './apiError';
import { t } from './i18n';
import { decideMcpAuthorization, getMcpAuthorizationRequest, type McpAuthorizationDecision, type McpAuthorizationRequest } from './mcpConnectionsApi';
import { defaultMcpPermissions, McpPermissionFields } from './McpPermissionFields';
import { currentAuthorization, useAuthorizationOnline } from './useAuthorizationOnline';
import { useLocale } from './useLocale';
import { agentFleetWorkspacePath } from './workspaceRouting';

export function safeMcpCallback(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return null;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return url.href;
  } catch { /* A response with an invalid callback cannot complete authorization. */ }
  return null;
}

export function McpConsentWorkspace(props: { request?: string; user: AuthUser }) {
  return <McpConsentRequest key={props.user.code + ':' + (props.request ?? '')} {...props} />;
}

const unavailable = '此连接请求已失效。请在 Agent 中重新发起连接。';

function terminalError(error: unknown) {
  if (!(error instanceof ApiError)) return;
  if (error.code === 'mcp_oauth_request_unavailable' || error.status === 404 || error.status === 410) return unavailable;
  if (error.status === 401 || error.status === 403) return '当前账号无法授权此连接，请核对账号后在 Agent 中重新发起连接。';
}

function McpConsentRequest({ request, user }: { request?: string; user: AuthUser }) {
  useLocale();
  const client = useQueryClient();
  const online = useAuthorizationOnline();
  const [permissions, setPermissions] = useState(defaultMcpPermissions);
  const [agentSelection, setAgentSelection] = useState('');
  const [agentError, setAgentError] = useState('');
  const key = ['mcp-authorization-request', user.code, request];
  const decision = useMutation({
    mutationKey: key, gcTime: 0, networkMode: 'always', retry: false,
    mutationFn: async ({ input, data }: { input: McpAuthorizationDecision; data: McpAuthorizationRequest }) => {
      if (!request || !currentAuthorization(client, key, data)) throw new Error('Stale MCP authorization');
      const result = await decideMcpAuthorization(request, input);
      const callback = safeMcpCallback(result.redirectUrl);
      return callback && new URL(callback).origin === data.redirectOrigin ? callback : null;
    },
  });
  const input = decision.variables?.input;
  const agentConflict = decision.error instanceof ApiError && decision.error.code === 'forbidden'
    && input?.decision === 'allow' && !!(input.agent_code || input.new_agent);
  const preview = useQuery({
    queryKey: key, queryFn: ({ signal }) => getMcpAuthorizationRequest(request ?? '', signal), retry: false, gcTime: 0,
    enabled: query => !!request && (decision.isIdle || agentConflict) && !terminalError(query.state.error),
    refetchOnWindowFocus: 'always', refetchOnReconnect: 'always',
    refetchInterval: query => query.state.status === 'success' ? 60_000 : false,
  });
  const requestData = preview.data;
  const agents = requestData?.available_agents.filter(agent => !agent.revoked_at && agent.owner_user_code === user.code) ?? [];
  const selectedAgent = agents.find(agent => agent.agent_code === agentSelection);
  const missingAgent = !!agentSelection && agentSelection !== 'new' && (!selectedAgent || agentConflict);
  const terminal = !request ? unavailable
    : decision.isSuccess && !decision.data ? '未能完成连接授权，请从 Agent 重新发起连接。'
    : terminalError(preview.error) ?? (!agentConflict && terminalError(decision.error));
  const busy = preview.isFetching || decision.isPending || decision.isSuccess;
  const offline = !online || preview.isPaused;

  async function retry() {
    const result = await preview.refetch();
    if (result.isSuccess) {
      setPermissions(defaultMcpPermissions);
      setAgentSelection('');
      setAgentError('');
      decision.reset();
    }
  }

  function decide(input: McpAuthorizationDecision) {
    if (busy || terminal || !requestData || !currentAuthorization(client, key, requestData) || client.isMutating({ mutationKey: key })) return;
    decision.mutate({ input, data: requestData }, { onSuccess: callback => { if (callback) window.location.replace(callback); } });
  }

  function allow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || missingAgent) return;
    setAgentError('');
    const approval = { decision: 'allow' as const, ...permissions };
    if (agentSelection === 'new') {
      const newAgent = readAgentRegistration(event.currentTarget);
      if (!newAgent) {
        setAgentError('请填写分身名称，并按下方提示检查标识和技能标签。');
        return;
      }
      decide({ ...approval, new_agent: newAgent });
    } else if (agentSelection) {
      decide({ ...approval, agent_code: agentSelection });
    } else {
      decide(approval);
    }
  }

  return <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50 px-4 py-6 sm:py-10">
    <section aria-labelledby="mcp-authorization-title" className={`ui-surface mx-auto space-y-5 p-4 sm:p-6 ${requestData && !terminal ? 'max-w-5xl' : 'max-w-xl'}`}>
      <header>
        <h1 id="mcp-authorization-title" className="text-xl font-bold text-slate-950">{t('授权 Team Synergy Connector')}</h1>
        {!terminal && <p className="mt-2 text-sm leading-6 text-slate-600">{t('请核对客户端、返回地址和你要授权的账号。')}</p>}
      </header>
      {terminal ? <>
        <p role="alert" className="rounded-lg bg-slate-100 p-4 text-sm text-slate-700">{t(terminal)}</p>
        <a className="ui-context-action" href={agentFleetWorkspacePath({}, { drawer: 'connect' })}>{t('返回 Agent 接入')}</a>
      </> : offline || preview.isError || (decision.isError && !agentConflict) ? <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm text-slate-700">{t(offline ? '当前离线。请恢复网络连接后重新核对授权请求。'
          : decision.isError ? '暂时无法确认授权结果。请重试以重新读取请求。' : '无法读取连接请求。')}</p>
        <button type="button" className="ui-button ui-button-secondary" disabled={!online || preview.isFetching} onClick={() => void retry()}>{t('重试')}</button>
      </div> : !requestData || (preview.isFetching && !preview.isFetchedAfterMount) ? <p role="status" className="text-sm text-slate-600">{t('正在读取连接请求…')}</p> : <form className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,4fr)_minmax(0,5fr)] lg:gap-8" onSubmit={allow}>
        <div className="min-w-0 space-y-4">
          <dl className="grid gap-4 rounded-xl bg-slate-50 p-4 text-sm text-slate-700 sm:grid-cols-2">
            <div><dt className="text-xs text-slate-600">{t('客户端')}</dt><dd className="mt-1 break-all font-semibold">{requestData.clientName}</dd></div>
            <div><dt className="text-xs text-slate-600">{t('授权账号')}</dt><dd className="mt-1 break-words font-semibold">{user.display_name} <span className="font-normal text-slate-600">@{user.account}</span></dd></div>
            <div className="sm:col-span-2"><dt className="text-xs text-slate-600">{t('完成后返回')}</dt><dd className="mt-1 break-all">{requestData.redirectOrigin}</dd></div>
          </dl>
          <p className="text-sm leading-6 text-slate-600">{t('Agent 在每次调用时指定项目。平台按你的当前项目权限检查每个请求。')}</p>
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <label className="block text-sm font-semibold text-slate-900">
              {t('选择授权身份')}
              <select className={agentFieldClass} value={agentSelection} disabled={busy} onChange={event => {
                setAgentSelection(event.target.value);
                setPermissions(defaultMcpPermissions);
                setAgentError('');
                decision.reset();
              }}>
                <option value="">{t('使用账号级授权')}</option>
                {missingAgent && !selectedAgent && <option disabled value={agentSelection}>{t('所选分身已不可用，请重新选择。')}</option>}
                {agents.map(agent => <option key={agent.agent_code} value={agent.agent_code}>{agent.display_name} · {agent.handle}</option>)}
                <option value="new">{t('新建分身并绑定')}</option>
              </select>
            </label>
            {agentSelection && <div role="status" className="space-y-1 text-sm leading-6 text-slate-700">
              {selectedAgent && <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-slate-800 [overflow-wrap:anywhere]">
                <code>{selectedAgent.handle}</code><code>{selectedAgent.agent_code}</code>
              </p>}
              <p>{t('绑定后，分身可按你的设置收发协作消息。写入委派还需要任务协作权限。')}</p>
              <p>{t('分身只能访问你有权限且已共享给它的项目。请在「我的 Agent」选择项目，勾选「共享给当前项目」，再回到 Agent 客户端验证。')}</p>
            </div>}
            {agentSelection === 'new' && <AgentRegistrationFields disabled={busy} />}
            {agentError && <p role="alert" className="text-sm text-rose-700">{t(agentError)}</p>}
          </div>
        </div>
        <div className="min-w-0 space-y-4">
          <McpPermissionFields agentBound={Boolean(agentSelection)} request={requestData} permissions={permissions} onChange={setPermissions} disabled={busy} />
          <p className="text-sm leading-6 text-slate-600">{t('你可在 Agent 接入页撤销连接。')}</p>
          {(agentConflict || missingAgent) && <p role="alert" className="text-sm text-rose-700">{t(agentConflict ? '所选分身不可用或名称已使用。' : '所选分身已不可用，请重新选择。')}</p>}
          <div className="flex flex-wrap justify-end gap-3">
            <button type="button" className="ui-button ui-button-secondary" disabled={busy} onClick={() => decide({ decision: 'deny' })}>{t(decision.isPending && input?.decision === 'deny' ? '正在提交…' : '拒绝')}</button>
            <button type="submit" className="ui-button ui-button-primary" disabled={busy || missingAgent}>{t(decision.isPending && input?.decision === 'allow' ? '正在授权…' : '确认授权')}</button>
          </div>
        </div>
      </form>}
    </section>
  </main>;
}
