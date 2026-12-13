import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { decideDeviceAuthorization, getDeviceAuthorizationRequest, type AuthUser, type DeviceAuthorizationRequest } from './api';
import { ApiError } from './apiError';
import { formatDateTime, t } from './i18n';
import { currentAuthorization, useAuthorizationOnline } from './useAuthorizationOnline';
import { useLocale } from './useLocale';
import { navigateWorkspace } from './workspaceNavigation';
import { agentFleetWorkspacePath } from './workspaceRouting';

type Decision = 'approve' | 'deny';
type DeviceProps = { user: AuthUser; code?: string };

function pendingRequest(request: DeviceAuthorizationRequest) {
  return request.status === 'pending' && Date.parse(request.expires_at) > Date.now();
}

function terminalError(error: unknown) {
  if (!(error instanceof ApiError)) return;
  if (error.code === 'access_denied') return '此授权请求已处理。请返回终端查看结果。';
  if (error.code === 'expired_token' || error.status === 404 || error.status === 410) return '授权请求已过期，请在终端重新登录。';
  if (error.status === 401 || error.status === 403 || ['unauthorized', 'auth_user_disabled', 'password_change_required', 'forbidden'].includes(error.code)) {
    return '当前账号无法授权此设备，请核对账号后在终端重新登录。';
  }
}

export function DeviceAuthorizationCard({ request, user, busy, decision, onDecision }: { request: DeviceAuthorizationRequest; user: AuthUser; busy: boolean; decision?: Decision; onDecision: (decision: Decision) => void }) {
  const identity = JSON.stringify([user.code, request.user_code, request.device_name, request.client_type, request.platform, request.expires_at]);
  const [confirmedFor, setConfirmedFor] = useState('');
  const confirmed = confirmedFor === identity;
  const [expired, setExpired] = useState('');
  const pending = !decision && expired !== identity && pendingRequest(request);
  useEffect(() => {
    if (!pending) return;
    const delay = Date.parse(request.expires_at) - Date.now();
    if (delay > 2_147_483_647) return;
    const timer = setTimeout(() => setExpired(identity), Math.max(0, delay));
    return () => clearTimeout(timer);
  }, [identity, pending, request.expires_at]);
  function submit(value: Decision) {
    if (!busy && !decision && expired !== identity && pendingRequest(request) && (value === 'deny' || confirmed)) onDecision(value);
  }
  const status = decision === 'approve' || request.status === 'approved' || request.status === 'consumed' ? '授权已完成，请返回终端继续。'
    : decision === 'deny' || request.status === 'denied' ? '已拒绝这次授权。' : '授权请求已过期，请在终端重新登录。';
  return <section className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
    <div><h1 className="text-xl font-bold">{t('授权 CLI 客户端')}</h1>{pending && <p className="mt-2 text-sm leading-6 text-slate-500">{t('核对终端中的授权码，只批准你本人发起的登录。')}</p>}</div>
    {pending ? <>
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <div><dt className="text-xs text-slate-500">{t('设备名称')}</dt><dd className="mt-1 break-words font-semibold">{request.device_name}</dd></div>
        <div><dt className="text-xs text-slate-500">{t('客户端')}</dt><dd className="mt-1">{request.client_type === 'cli' ? 'tsp' : request.client_type}{request.platform && ` · ${request.platform}`}</dd></div>
        <div><dt className="text-xs text-slate-500">{t('授权账号')}</dt><dd className="mt-1 break-words font-semibold">{user.display_name} <span className="font-normal text-slate-500">@{user.account}</span></dd></div>
        <div><dt className="text-xs text-slate-500">{t('有效期至')}</dt><dd className="mt-1">{formatDateTime(request.expires_at)}</dd></div>
      </dl>
      <div className="rounded-xl border border-cyan-200 bg-cyan-50 p-4 text-center">
        <p className="text-xs font-medium text-cyan-800">{t('授权码')}</p>
        <code className="mt-2 block break-all text-2xl font-bold tracking-widest text-cyan-950">{request.user_code}</code>
      </div>
      <p className="text-sm leading-6 text-slate-600">{t('授权后，该 CLI 可以在你的账号权限范围内访问项目。你可以随时在设备管理中吊销授权。')}</p>
      <label className="flex items-start gap-2 text-sm leading-6 text-slate-700">
        <input type="checkbox" className="mt-1.5" checked={confirmed} disabled={busy} onChange={event => setConfirmedFor(event.target.checked ? identity : '')} />
        {t('我已核对授权码，并确认这是我正在登录的客户端。')}
      </label>
      <div className="flex justify-end gap-3">
        <button type="button" className="ui-button ui-button-secondary" disabled={busy} onClick={() => submit('deny')}>{t('拒绝')}</button>
        <button type="button" className="ui-button ui-button-primary" disabled={busy || !confirmed} onClick={() => submit('approve')}>{t('确认授权')}</button>
      </div>
    </> : <p role="status" className="rounded-lg bg-slate-50 p-4 text-sm font-medium text-slate-700">{t(status)}</p>}
  </section>;
}

export function DeviceAuthorization(props: DeviceProps) {
  return <DeviceRequest key={JSON.stringify([props.user.code, props.code])} {...props} />;
}

const normalizeCode = (value: string) => value.replace(/[\s-]/g, '').toUpperCase();

function DeviceRequest({ user, code = '' }: DeviceProps) {
  useLocale();
  const client = useQueryClient();
  const online = useAuthorizationOnline();
  const [entry, setEntry] = useState(code);
  const key = ['device-authorization', user.code, code];
  const decision = useMutation({
    mutationKey: key, gcTime: 0, networkMode: 'always', retry: false,
    mutationFn: async ({ value, preview }: { value: Decision; preview: DeviceAuthorizationRequest }) => {
      if (!currentAuthorization(client, key, preview) || !pendingRequest(preview)) throw new Error('Stale authorization request');
      const result = await decideDeviceAuthorization(code, value);
      if (!result || typeof result !== 'object' || !('status' in result) || result.status !== (value === 'approve' ? 'approved' : 'denied')) {
        throw new Error('Invalid authorization result');
      }
      return { value, preview };
    },
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['devices', user.code] }); },
  });
  const request = useQuery({
    queryKey: key, queryFn: () => getDeviceAuthorizationRequest(code), gcTime: 0, retry: false,
    enabled: query => Boolean(code) && decision.isIdle && !terminalError(query.state.error),
    refetchOnWindowFocus: 'always', refetchOnReconnect: 'always',
    refetchInterval: query => query.state.status === 'success' && query.state.data && pendingRequest(query.state.data) ? 5000 : false,
  });
  const data = request.data;
  const terminal = terminalError(request.error) ?? terminalError(decision.error);
  const mismatch = data && (typeof data.user_code !== 'string' || normalizeCode(data.user_code) !== normalizeCode(code));
  const offline = !online || request.isPaused;
  async function retry() {
    const result = await request.refetch();
    if (result.isSuccess) decision.reset();
  }
  function decide(value: Decision) {
    if (!data || mismatch || !pendingRequest(data) || !currentAuthorization(client, key, data) || client.isMutating({ mutationKey: key })) return;
    decision.mutate({ value, preview: data });
  }
  function submit(event: FormEvent) { event.preventDefault(); if (entry.trim()) navigateWorkspace(`/agent/authorize?${new URLSearchParams({ code: entry.trim().toUpperCase() })}`); }
  function content() {
    if (!code) return <form onSubmit={submit} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-6">
      <h1 className="text-xl font-bold">{t('授权 CLI 客户端')}</h1>
      <label className="block text-sm font-medium">{t('输入终端显示的授权码')}<input required autoFocus autoComplete="off" maxLength={32} className="form-control mt-2 w-full font-mono uppercase" value={entry} onChange={event => setEntry(event.target.value)} /></label>
      <button type="submit" className="ui-button ui-button-primary">{t('继续')}</button>
    </form>;
    if (decision.data) return <DeviceAuthorizationCard request={decision.data.preview} user={user} busy decision={decision.data.value} onDecision={decide} />;
    if (decision.isPending) return <p role="status" className="p-6 text-sm text-slate-500">{t('正在提交…')}</p>;
    if (terminal || mismatch) return <div className="space-y-3">
      <p role="alert" className="text-sm text-slate-700">{t(terminal ?? '授权码不匹配，请重新核对终端中的授权码。')}</p>
      <a className="ui-context-action" href="/agent/authorize">{t('重新输入授权码')}</a>
    </div>;
    if (offline || request.isError || decision.isError) return <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-slate-700">{t(offline ? '当前离线。请恢复网络连接后重新核对授权请求。'
        : decision.isError ? '暂时无法确认授权结果。请重试以重新读取请求。' : '无法读取连接请求。')}</p>
      <button type="button" className="ui-button ui-button-secondary" disabled={!online || request.isFetching} onClick={() => void retry()}>{t('重试')}</button>
    </div>;
    if (!data || (request.isFetching && !request.isFetchedAfterMount)) return <p role="status" className="p-6 text-sm text-slate-500">{t('正在加载…')}</p>;
    return <DeviceAuthorizationCard request={data} user={user} busy={request.isFetching} onDecision={decide} />;
  }
  return <main className="min-h-0 flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6"><div className="mx-auto max-w-xl space-y-4">
    <p className="text-xs font-bold tracking-[0.16em] text-cyan-700">TEAM SYNERGY</p>
    {content()}
    <a className="ui-context-action" href={agentFleetWorkspacePath({}, { drawer: 'connect', setup: 'local' })}>{t('返回 CLI 接入')}</a>
  </div></main>;
}
