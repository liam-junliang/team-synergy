import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { t, formatDateTime } from './i18n.ts';
import { useLocale } from './useLocale';
import { navigateWorkspace } from './workspaceNavigation';
import { agentFleetWorkspacePath, agentMemoryWorkspacePath } from './workspaceRouting';
import { listProjects } from './api';
import { ApiError } from './apiError';
import { memoryCenterKey } from './memoryCenterApi';
import {
  editPersonalMemory, refreshPersonalMemory, sameMemoryRevision, listPersonalMemory, personalMemoryConflict,
  personalMemoryDetailKey, personalMemoryListKey, personalMemoryQueryKey, personalProjectLabel, renewPersonalMemory, withdrawPersonalMemory,
  type PersonalMemoryEdit, type PersonalMemoryFilter, type PersonalMemoryView, type PersonalMemoryWithdraw,
} from './personalMemoryApi';

const stateLabel = { active: '使用中', withdrawn: '已撤回' } as const;
const syncLabel = { not_queued: '尚未同步', pending: '排队中', processing: '同步中', synced: '已同步', needs_reconcile: '同步待恢复' } as const;
const errorText = () => t('记忆操作未完成，请稍后重试。');
const date = (value: string) => formatDateTime(value);
const inputStyle = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-cyan-500 focus:ring-2 focus:ring-cyan-100 disabled:bg-slate-100';

export function PersonalMemoryEditor({ value, onSave, onCancel, onRefresh }: {
  value: PersonalMemoryView; onSave: (input: PersonalMemoryEdit) => Promise<unknown>;
  onCancel: () => void; onRefresh: () => Promise<unknown>;
}) {
  const [text, setText] = useState(value.text);
  const [reason, setReason] = useState('');
  const [baseRevision, setBaseRevision] = useState(value.revision);
  const [openedSource] = useState(value.source);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  const newer = value.revision !== baseRevision;
  const identityChanged = value.source !== openedSource;
  const conflict = personalMemoryConflict(error) || newer || identityChanged;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || identityChanged || newer || !text.trim() || text.trim().length > 4000 || reason.trim().length > 1000) return;
    inFlight.current = true; setPending(true); setError(null);
    try { await onSave({ expectedRevision: baseRevision, text: text.trim(), ...(reason.trim() ? { reason: reason.trim() } : {}) }); }
    catch (failure) { setError(failure); }
    finally { inFlight.current = false; setPending(false); }
  }
  return <form onSubmit={event => void submit(event)} aria-label={t('编辑个人记忆')} className="space-y-4 rounded-xl border border-cyan-200 bg-cyan-50/40 p-4">
    <div><h3 className="text-sm font-semibold text-slate-900">{t(value.status === 'withdrawn' ? '编辑并恢复记忆' : '编辑个人记忆')}</h3>
      <p className="mt-1 text-xs leading-5 text-slate-500">{t('保存会创建新修订，适用范围保持不变。旧版本将停止作为有效记忆使用。')}</p></div>
    <label className="block space-y-1.5 text-sm font-medium text-slate-700"><span>{t('记忆内容')}</span><textarea aria-label={t('记忆内容')} rows={6} maxLength={4000} value={text} disabled={pending} onChange={event => setText(event.target.value)} className={inputStyle} required /></label>
    <label className="block space-y-1.5 text-sm font-medium text-slate-700"><span>{t('修改原因（可选）')}</span><input aria-label={t('修改原因（可选）')} maxLength={1000} value={reason} disabled={pending} onChange={event => setReason(event.target.value)} className={inputStyle} /></label>
    {conflict && <div role="alert" className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <p>{t('记忆已出现更新。你的草稿已保留，请读取当前版本并核对后再保存。')}</p>
      <button type="button" disabled={pending} onClick={() => { void onRefresh().catch(setError); }} className="ui-context-action">{t('读取当前版本')}</button>
      {newer && !identityChanged && <><p className="whitespace-pre-wrap rounded-lg bg-white/80 p-3 text-xs leading-5">{t('当前版本 r{revision} 的内容', { revision: value.revision })}{'\n'}{value.text}</p>
        <button type="button" disabled={pending} className="ui-button ui-button-secondary text-xs" onClick={() => { setBaseRevision(value.revision); setError(null); }}>{t('已核对，以当前版本继续保存草稿')}</button></>}
    </div>}
    {Boolean(error) && !personalMemoryConflict(error) && <p role="alert" className="break-words text-sm text-rose-700">{errorText()}</p>}
    <div className="flex flex-wrap gap-2"><button type="submit" disabled={pending || !text.trim() || newer || identityChanged} className="ui-button ui-button-primary">{t(pending ? '正在保存…' : value.status === 'withdrawn' ? '保存并恢复' : '保存新修订')}</button><button type="button" disabled={pending} onClick={onCancel} className="ui-button ui-button-secondary">{t('取消')}</button></div>
  </form>;
}

export function PersonalMemoryWithdrawal({ value, onWithdraw, onCancel }: {
  value: PersonalMemoryView; onWithdraw: (input: PersonalMemoryWithdraw) => Promise<unknown>; onCancel: () => void;
}) {
  const [expectedRevision] = useState(value.revision);
  const [openedSource] = useState(value.source);
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inFlight = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || value.source !== openedSource || value.revision !== expectedRevision || reason.trim().length > 1000) return;
    inFlight.current = true; setPending(true); setError(null);
    try { await onWithdraw({ expectedRevision, ...(reason.trim() ? { reason: reason.trim() } : {}) }); }
    catch (failure) { setError(failure); }
    finally { inFlight.current = false; setPending(false); }
  }
  return <form onSubmit={event => void submit(event)} aria-label={t('撤回个人记忆')} className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
    <h3 className="text-sm font-semibold text-amber-950">{t('确认撤回这条记忆？')}</h3>
    <p className="text-sm leading-6 text-amber-900">{t('撤回后，Agent 将不能继续引用这条记忆。历史修订仍仅供你查看，存储副本清理进度会继续显示。')}</p>
    <label className="block space-y-1.5 text-sm text-slate-700"><span>{t('撤回原因（可选）')}</span><input aria-label={t('撤回原因（可选）')} maxLength={1000} value={reason} disabled={pending} onChange={event => setReason(event.target.value)} className={inputStyle} /></label>
    {Boolean(error) && <p role="alert" className="break-words text-sm text-rose-700">{personalMemoryConflict(error) ? t('记忆已更新，撤回尚未执行。请取消后读取当前版本再确认。') : errorText()}</p>}
    {(value.source !== openedSource || value.revision !== expectedRevision) && <p role="alert" className="text-sm text-amber-900">{t('记忆已更新，撤回尚未执行。请取消后读取当前版本再确认。')}</p>}
    <div className="flex gap-2"><button type="submit" disabled={pending || value.source !== openedSource || value.revision !== expectedRevision} className="ui-button border-amber-400 bg-amber-900 text-white hover:bg-amber-800">{t(pending ? '正在撤回…' : '确认撤回')}</button><button type="button" disabled={pending} onClick={onCancel} className="ui-button ui-button-secondary">{t('取消')}</button></div>
  </form>;
}

export function PersonalMemoryDetails({ value, onEdit, onWithdraw, onRenew, renewing = false }: {
  value: PersonalMemoryView; onEdit: () => void; onWithdraw: () => void; onRenew?: () => void; renewing?: boolean;
}) {
  const cleanup = value.projection.cleanupPending;
  const reviewNeeded = value.status === 'active' && value.reviewNeeded === true;
  return <article aria-label={t('个人记忆详情')} className="space-y-5">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><div className="flex flex-wrap items-center gap-2"><h2 className="text-base font-bold text-slate-900">{t('记忆详情')}</h2><span className={`rounded-md px-2 py-0.5 text-xs ${value.status === 'active' ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>{t(stateLabel[value.status])}</span>{reviewNeeded && <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs text-amber-800">{t('待复审')}</span>}</div>
      <p className="mt-1 text-xs text-slate-500">{t('当前修订 r{revision}', { revision: value.revision })}{' · '}{date(value.updatedAt)}</p></div>
      <div className="flex flex-wrap gap-2">{reviewNeeded && onRenew && <button type="button" disabled={renewing} onClick={onRenew} className="ui-button ui-button-secondary text-xs text-cyan-800">{t(renewing ? '正在确认…' : '确认仍有效')}</button>}<button type="button" disabled={renewing} onClick={onEdit} className="ui-button ui-button-secondary text-xs">{t(value.status === 'withdrawn' ? '编辑并恢复' : '编辑')}</button>{value.status === 'active' && <button type="button" disabled={renewing} onClick={onWithdraw} className="ui-button ui-button-secondary text-xs text-amber-900">{t('撤回')}</button>}</div></div>
    {reviewNeeded && <p role="status" className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-900">{t('超过 30 天未复审，检索排序已轻微降权；确认后恢复正常权重。')}</p>}
    <p className="whitespace-pre-wrap break-words rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm leading-7 text-slate-800">{value.text}</p>
    <dl className="grid gap-4 text-sm sm:grid-cols-2">
      <div><dt className="text-xs text-slate-500">{t('可见范围')}</dt><dd className="mt-1 font-medium text-slate-800">{t('仅本人可见')}</dd></div>
      <div className="min-w-0">
        <dt className="text-xs text-slate-500">{t('适用范围')}</dt>
        <dd className="mt-1 font-medium text-slate-800">
          {t(value.applicability === 'account' ? '跨项目个人偏好' : value.historicalProject ? '仅限原项目' : '仅当前项目')}
          {value.applicability === 'project' && <span className="ml-2 break-words text-xs text-slate-500">{personalProjectLabel(value)}</span>}
        </dd>
      </div>
    </dl>
    <section aria-label={t('个人记忆同步状态')} className="rounded-xl border border-slate-200 p-4"><h3 className="text-xs font-semibold text-slate-600">{t('检索与清理状态')}</h3><p role="status" className={`mt-2 text-sm font-medium ${value.projection.status === 'needs_reconcile' ? 'text-amber-800' : 'text-slate-800'}`}>{t(syncLabel[value.projection.status])}</p>
      <p className="mt-1 text-xs leading-5 text-slate-500">{t(value.status === 'withdrawn' ? '这条记忆已停用。撤回不等待索引副本清理完成。' : '保存后立即以新修订为准，检索索引会在后台更新。')}</p>
      {cleanup && <p className="mt-2 text-xs text-amber-800">{t('旧版本已停用，存储副本仍在清理。')}</p>}
      {value.projection.lastError && <p className="mt-2 break-words text-xs text-amber-800">{t('同步尚未完成，后台将继续重试。')} <code>{value.projection.lastError}</code></p>}
    </section>
    <details className="rounded-xl border border-slate-200 p-4">
      <summary className="cursor-pointer text-sm font-semibold text-slate-700">{t('来源与引用')}</summary>
      <dl className="mt-3 space-y-2 text-xs">
        <div><dt className="text-slate-500">{t('来源项目')}</dt><dd className="mt-1 break-words text-slate-700">{personalProjectLabel(value)}</dd></div>
        <div><dt className="text-slate-500">{t('来源会话')}</dt><dd className="mt-1 break-all font-mono text-slate-700">{value.provenance.sessionId}</dd></div>
        <div><dt className="text-slate-500">{t('来源事件')}</dt><dd className="mt-1 break-all font-mono text-slate-700">{value.provenance.eventId}</dd></div>
        <div><dt className="text-slate-500">{t('采集回执')}</dt><dd className="mt-1 break-all font-mono text-slate-700">{value.provenance.receiptCode}</dd></div>
        <div><dt className="text-slate-500">{t('当前修订引用')}</dt><dd className="mt-1 break-all font-mono text-slate-700">{value.revisionSource}</dd></div>
      </dl>
    </details>
    <section aria-label={t('修订历史')}><h3 className="text-sm font-semibold text-slate-800">{t('修订历史')}</h3><ol className="mt-3 space-y-3">{value.history.map(revision => <li key={revision.source} className="rounded-xl border border-slate-200 p-3"><div className="flex flex-wrap items-center gap-2 text-xs text-slate-500"><strong className="text-slate-700">r{revision.revision}</strong><span>{t(stateLabel[revision.status])}</span><time dateTime={revision.createdAt}>{date(revision.createdAt)}</time></div><p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-700">{revision.text}</p>{revision.reason && <p className="mt-2 break-words text-xs text-slate-500">{t('变更原因：{reason}', { reason: revision.reason })}</p>}</li>)}</ol></section>
  </article>;
}

export function PersonalMemoryWorkbench({ ownerCode, initialProject, fromTree, embedded = false, context, onBusyChange, teamCode, agentReturnPath }: {
  ownerCode: string; initialProject?: string; embedded?: boolean; onBusyChange?: (busy: boolean) => void;
  fromTree?: { source: string; onBack: () => void };
  teamCode?: string; agentReturnPath?: string;
  context?: { projectCode?: string; projects: Array<{ code: string; name: string }>; serviceEnabled?: boolean };
}) {
  useLocale();
  const client = useQueryClient();
  const [status, setStatus] = useState<PersonalMemoryFilter>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [searchDraft, setSearchDraft] = useState('');
  const [search, setSearch] = useState('');
  const selectedButton = useRef<HTMLButtonElement>(null);
  const detailPanel = useRef<HTMLElement>(null);
  const [pendingOperation, setOperation] = useState<{ kind: 'edit' | 'withdraw'; source: string } | null>(null);
  const [message, setMessage] = useState('');
  const [page, setPage] = useState({ ownerCode, initialProject, cursors: [] as string[] });
  function changePage(cursors: string[]) {
    setPage({ ownerCode, initialProject, cursors });
    setSelected(null);
    setMessage('');
  }
  function changeStatus(filter: PersonalMemoryFilter) {
    setStatus(filter);
    changePage([]);
  }
  function applySearch(value: string) {
    const term = value.trim();
    setSearchDraft(term);
    setSearch(term);
    changePage([]);
  }
  function selectMemory(code: string) {
    setSelected(code);
    setMessage('');
    if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1023px)').matches) {
      detailPanel.current?.focus({ preventScroll: true });
      detailPanel.current?.scrollIntoView({ block: 'start' });
    }
  }
  // A source change can also arrive through browser history, bypassing the select.
  const scopeChanged = page.ownerCode !== ownerCode || page.initialProject !== initialProject;
  if (scopeChanged) {
    applySearch('');
    setOperation(null);
  }
  const operation = scopeChanged ? null : pendingOperation;
  const cursors = scopeChanged ? [] : page.cursors;
  const cursor = cursors.at(-1);
  const expired = (error: unknown) => Boolean(cursor) && error instanceof ApiError && error.code === 'memory_invalid';
  const projectDirectory = useQuery({ queryKey: ['projects', 'switcher', ownerCode], queryFn: () => listProjects(), enabled: !context, staleTime: 30000, retry: false });
  const term = scopeChanged ? '' : search;
  const listKey = personalMemoryListKey(ownerCode, status, initialProject, cursor, term);
  const list = useQuery({
    queryKey: listKey,
    enabled: !fromTree,
    queryFn: ({ signal }) => listPersonalMemory(status, initialProject, cursor, signal, term),
    gcTime: term ? 0 : undefined,
    refetchOnWindowFocus: !term, refetchOnReconnect: !term,
    retry: false, refetchInterval: query => term || expired(query.state.error) ? false : 10000,
  });
  const items = fromTree || list.error ? undefined : list.data?.items;
  const nextCursor = !list.error && list.data?.nextCursor && !cursors.includes(list.data.nextCursor) ? list.data.nextCursor : undefined;
  const chosen = items?.find(item => !scopeChanged && item.source === selected) ?? items?.[0];
  const source = operation?.source ?? fromTree?.source ?? chosen?.source;
  const summary = chosen?.source === source ? chosen : undefined;
  const detailKey = personalMemoryDetailKey(ownerCode, source ?? '');
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => {
      if (!source) throw Error('No personal memory selected');
      const cached = client.getQueryData<PersonalMemoryView>(detailKey);
      return refreshPersonalMemory(source, summary && cached && summary.revision > cached.revision ? undefined : cached, signal);
    },
    enabled: Boolean(source), retry: false,
    // The normal list already polls the current revision. Never replay a private search just to check one item.
    refetchInterval: query => fromTree || term || operation || query.state.error ? 10000 : false,
  });
  const edit = useMutation({ mutationFn: ({ code, input }: { code: string; input: PersonalMemoryEdit }) => editPersonalMemory(code, input) });
  const withdraw = useMutation({ mutationFn: ({ code, input }: { code: string; input: PersonalMemoryWithdraw }) => withdrawPersonalMemory(code, input) });
  const renew = useMutation({ mutationFn: ({ code, expectedRevision }: { code: string; expectedRevision: number }) => renewPersonalMemory(code, { expectedRevision }) });
  const occupied = operation !== null || renew.isPending;
  useEffect(() => { onBusyChange?.(occupied); return () => onBusyChange?.(false); }, [occupied, onBusyChange]);
  const record = detail.data?.source === source ? detail.data : undefined;
  const behind = Boolean(summary && record && summary.revision > record.revision);
  const { refetch: refetchDetail } = detail;
  useEffect(() => {
    if (behind) void refetchDetail({ cancelRefetch: false });
  }, [behind, source, summary?.revision, refetchDetail]);
  const newerList = summary && record && (behind ||
    (list.dataUpdatedAt > detail.dataUpdatedAt && sameMemoryRevision(summary, record)));
  const latest = newerList ? { ...summary, history: behind ? [] : record.history } : record;
  const current = latest && summary?.historicalProject && !latest.historicalProject
    ? { ...latest, projectName: undefined, historicalProject: true } : latest;
  const changedResult = term && current && summary && !sameMemoryRevision(current, summary);
  const directory = context?.projects ?? projectDirectory.data ?? [];
  const projects = new Map(directory.map(value => [value.code, value.name]));
  for (const value of items ?? []) {
    if (value.historicalProject || !projects.has(value.projectCode)) projects.set(value.projectCode, personalProjectLabel(value));
  }
  if (current?.historicalProject) projects.set(current.projectCode, personalProjectLabel(current));
  if (initialProject && !projects.has(initialProject)) projects.set(initialProject, initialProject);
  const workspace = { projectCode: context?.projectCode, teamCode, agentReturnPath };
  const filterPath = (sourceProject?: string) => agentMemoryWorkspacePath(workspace, { view: 'personal', sourceProject });
  const canSetUp = context ? context.serviceEnabled && directory.length > 0 : true;
  async function refresh() { await Promise.all([list.refetch(), ...(source ? [detail.refetch()] : [])]); }
  async function changed(value: PersonalMemoryView, action: 'edit' | 'withdraw' | 'renew') {
    client.setQueryData(personalMemoryDetailKey(ownerCode, value.source), value);
    setSelected(value.source);
    setOperation(null);
    setMessage(action === 'withdraw' ? '记忆已撤回。' : action === 'renew' ? '已确认记忆仍然有效。' : '新修订已保存。');
    await Promise.all([client.invalidateQueries({ queryKey: personalMemoryQueryKey(ownerCode) }),
      client.invalidateQueries({ queryKey: memoryCenterKey(ownerCode).slice(0, 2) })]);
  }
  const Container = embedded ? 'section' : 'main';
  return <Container className={embedded ? '' : 'min-h-0 flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 lg:p-8'}><div className={embedded ? 'space-y-4' : 'mx-auto max-w-6xl space-y-5'}>
    {fromTree
      ? <button type="button" className="ui-button ui-button-secondary" disabled={occupied} onClick={fromTree.onBack}>{t('返回个人记忆树图')}</button>
      : <>
    {!embedded && <header className="flex flex-wrap items-start justify-between gap-4"><div><div className="flex items-center gap-2"><span aria-hidden="true" className="h-2 w-2 rounded-full bg-cyan-500" /><p className="text-xs font-semibold tracking-wide text-cyan-700">{t('个人空间')}</p></div><h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-900">{t('我的记忆')}</h1><p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500">{t('查看 Agent 为你积累的偏好，纠正或撤回不合适的内容。个人记忆仅本人可见，与项目共享共识分开。')}</p></div><a href="/account" className="ui-button ui-button-secondary text-sm">{t('个人设置')}</a></header>}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="grid min-w-0 flex-1 grid-cols-2 gap-3 sm:flex sm:flex-wrap">
        <form role="search" className="col-span-2 flex min-w-0 flex-wrap items-center gap-2 sm:min-w-64 sm:flex-1 lg:max-w-md"
          onSubmit={event => { event.preventDefault(); if (!occupied) applySearch(searchDraft); }}>
          <input type="search" className="form-control min-w-0 flex-1" aria-label={t('搜索个人记忆')} autoComplete="off" maxLength={120}
            value={scopeChanged ? '' : searchDraft} disabled={occupied} placeholder={t('搜索记忆正文')}
            onChange={event => setSearchDraft(event.target.value)} />
          <button type="submit" className="ui-button ui-button-secondary" disabled={occupied || (!term && !searchDraft.trim())}>{t('搜索')}</button>
          {(term || searchDraft) && <button type="button" className="ui-context-action" disabled={occupied} onClick={() => applySearch('')}>{t('清除搜索')}</button>}
        </form>
        <label className="flex min-w-0 flex-col gap-1 text-sm text-slate-600 sm:flex-row sm:items-center sm:gap-2">
          <span>{t('记忆状态')}</span>
          <select aria-label={t('记忆状态')} value={status} disabled={occupied} className="min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2"
            onChange={event => changeStatus(event.target.value as PersonalMemoryFilter)}>
            <option value="active">{t('使用中')}</option><option value="withdrawn">{t('已撤回')}</option><option value="all">{t('全部记忆')}</option>
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-1 text-sm text-slate-600 sm:flex-row sm:items-center sm:gap-2">
          <span>{t('来源项目')}</span>
          <select aria-label={t('来源项目')} value={initialProject ?? ''} disabled={occupied} className="min-w-0 text-ellipsis rounded-lg border border-slate-300 bg-white px-3 py-2 sm:max-w-96"
            onChange={event => navigateWorkspace(filterPath(event.target.value || undefined))}>
            <option value="">{t('全部来源项目')}</option>
            {[...projects].map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
        </label>
      </div>
      {!embedded && <button type="button" disabled={list.isFetching || detail.isFetching} className="ui-button ui-button-secondary" onClick={() => void refresh()}>{t('刷新记忆')}</button>}
    </div>
    {(initialProject || term) && <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs leading-5 text-slate-500">
      {term && <span role="status" className="min-w-0 [overflow-wrap:anywhere]">{t('包含“{query}”的记忆', { query: term })}</span>}
      {initialProject && <span className="min-w-0 break-words">{t('来自 {project} 的记忆', { project: projects.get(initialProject) ?? initialProject })}</span>}
      {initialProject && !occupied && <a href={filterPath()} className="text-cyan-700 underline">{t('查看全部个人记忆')}</a>}
    </p>}
    </>}
    {message && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{t(message)}</p>}
    {changedResult && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p>{t('搜索后这条记忆已更新，请重新核对搜索结果。')}</p>
      <button type="button" className="ui-button ui-button-secondary" disabled={occupied || list.isFetching}
        onClick={() => void list.refetch()}>{t('刷新搜索结果')}</button>
    </div>}
    <div className={source && !fromTree ? 'grid items-start gap-5 lg:grid-cols-[minmax(250px,320px)_minmax(0,1fr)]' : ''}>
      {!fromTree && <section aria-label={t('个人记忆列表')} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"><div className="border-b border-slate-100 px-4 py-3"><h2 className="text-sm font-semibold text-slate-800">{t('记忆条目')}</h2>{occupied && <p className="mt-1 text-xs text-slate-500">{t('完成或取消当前操作后可切换记忆。')}</p>}</div>
        {list.isPending ? <p role="status" className="p-5 text-sm text-slate-500">{t('正在读取个人记忆…')}</p> :
          expired(list.error) ? <div role="alert" className="space-y-3 p-5 text-sm text-amber-900">
            <p>{t('此页已失效，请从第一页重新查看。')}</p>
            <button type="button" disabled={occupied} onClick={() => changePage([])} className="ui-button ui-button-secondary text-xs">{t('回到第一页')}</button>
          </div> : list.error ? <div role="alert" className="space-y-3 p-5 text-sm text-rose-700">
            <p>{t('个人记忆暂时无法读取，请重试。')}</p>
            <button type="button" onClick={() => void list.refetch()} className="ui-button ui-button-secondary text-xs">{t('重试')}</button>
          </div> : items?.length ? (
            <ul key={JSON.stringify(listKey)} className="max-h-[40vh] divide-y divide-slate-100 overflow-y-auto lg:max-h-[65vh]">
              {items.map(item => {
                const value = current?.source === item.source && current.revision >= item.revision ? current : item;
                return <li key={value.source}>
                <button type="button" aria-pressed={source === value.source} aria-controls="personal-memory-detail" disabled={occupied}
                  ref={source === value.source ? selectedButton : undefined} onClick={() => selectMemory(value.source)}
                  className={`w-full space-y-2 border-l-2 p-4 text-left transition disabled:cursor-default ${source === value.source ? 'border-cyan-500 bg-cyan-50/60' : 'border-transparent hover:bg-slate-50'}`}>
                  <p className="line-clamp-3 break-words text-sm leading-6 text-slate-800">{value.text}</p>
                  <div className="flex flex-wrap gap-2 text-[11px] text-slate-500">
                    <span>{t(value.applicability === 'account' ? '跨项目' : '项目内')}</span><span>{t(stateLabel[value.status])}</span>
                    {value.status === 'active' && value.reviewNeeded && <span className="text-amber-700">{t('待复审')}</span>}
                    <span>r{value.revision}</span>
                    {!initialProject && value.historicalProject && <span className="break-all">{personalProjectLabel(value)}</span>}
                  </div>
                </button>
              </li>;
              })}
            </ul>
          ) : cursor ? <p role="status" className="p-5 text-sm text-slate-600">{t('此页已没有记忆，请返回上一页。')}</p>
            : term ? <p role="status" className="p-5 text-sm text-slate-600">{t('未找到匹配的个人记忆。请更换关键词或调整筛选条件。')}</p> : (
          <div className="space-y-2 p-5">
            <p className="text-sm font-medium text-slate-800">{t(status === 'withdrawn' ? '还没有撤回的记忆'
              : initialProject ? '此来源项目暂无匹配的记忆。' : status === 'active' ? '暂无使用中的记忆。' : '这里还没有记忆')}</p>
            {status !== 'all' ? <button type="button" className="ui-button ui-button-secondary" disabled={occupied}
              onClick={() => changeStatus('all')}>{t('全部记忆')}</button> :
              !initialProject && !occupied && <>
                <p className="text-sm leading-6 text-slate-600">{t(context?.serviceEnabled === false ? '服务接收开关未开启，已有记录仍可查阅。'
                  : canSetUp ? '试着在新会话中告诉 Agent 你的工作偏好，例如“回复时先给结论，再列出原因”。'
                    : '个人偏好仅你可见。可以在采集记录中核对事件的处理情况。')}</p>
                <div className="flex flex-wrap gap-2 pt-1">
                  {canSetUp && <a className="ui-button ui-button-primary" href={agentFleetWorkspacePath(workspace, { drawer: 'connect', setup: 'capture' })}>{t('查看本机接入与诊断')}</a>}
                  <a className="ui-button ui-button-secondary" href={agentMemoryWorkspacePath(workspace, { view: 'processing' })}>{t('查看采集记录')}</a>
                </div>
              </>}
          </div>
        )}
        {!expired(list.error) && (cursor || nextCursor) && <nav aria-label={t('个人记忆分页')} className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-4 py-3">
          <button type="button" className="ui-button ui-button-secondary text-xs" disabled={occupied || !cursor} onClick={() => changePage(cursors.slice(0, -1))}>{t('上一页')}</button>
          <span role="status" className="text-xs text-slate-600">{t('第 {page} 页', { page: cursors.length + 1 })}</span>
          <button type="button" className="ui-button ui-button-secondary text-xs" disabled={occupied || !nextCursor} onClick={() => nextCursor && changePage([...cursors, nextCursor])}>{t('下一页')}</button>
        </nav>}
        {!list.error && list.data?.truncated && !nextCursor && <p className="border-t border-slate-100 p-4 text-xs text-amber-800">{t('这里只显示部分记忆，可以按项目缩小范围查看。')}</p>}
      </section>}
      {source && <section aria-label={t('所选个人记忆')} ref={detailPanel} tabIndex={-1} id="personal-memory-detail"
        className="min-w-0 scroll-mt-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm focus-visible:outline-cyan-600 sm:p-6">
        {!fromTree && <button type="button" className="ui-next-action mb-3 lg:hidden" disabled={occupied} onClick={() => {
          selectedButton.current?.focus({ preventScroll: true });
          selectedButton.current?.scrollIntoView({ block: 'center' });
        }}>{t('返回记忆列表')}</button>}
        {detail.isPending || (behind && !detail.error && !occupied) ? <p role="status" className="text-sm text-slate-500">{t('正在读取记忆详情…')}</p> : detail.error && !occupied ? <div role="alert" className="space-y-3 text-sm text-rose-700"><p>{t('这条记忆暂不可用，请刷新后重新选择。')}</p><button type="button" className="ui-button ui-button-secondary text-xs" onClick={() => void detail.refetch()}>{t('重试')}</button></div> : current ? <div className="space-y-5">
          {detail.error && occupied && <p role="alert" className="text-xs text-amber-900">{t('当前版本暂时无法刷新，你的草稿仍然保留。')}</p>}
          {operation?.kind === 'edit' ? <PersonalMemoryEditor value={current} onCancel={() => setOperation(null)} onRefresh={() => detail.refetch()} onSave={async input => changed(await edit.mutateAsync({ code: operation.source, input }), 'edit')} /> : operation?.kind === 'withdraw' ? <PersonalMemoryWithdrawal value={current} onCancel={() => setOperation(null)} onWithdraw={async input => changed(await withdraw.mutateAsync({ code: operation.source, input }), 'withdraw')} /> : <PersonalMemoryDetails value={current} renewing={renew.isPending} onRenew={() => void renew.mutateAsync({ code: current.source, expectedRevision: current.revision }).then(next => changed(next, 'renew')).catch(() => setMessage('记忆操作未完成，请稍后重试。'))} onEdit={() => setOperation({ kind: 'edit', source: current.source })} onWithdraw={() => setOperation({ kind: 'withdraw', source: current.source })} />}
        </div> : null}
      </section>}
    </div>
  </div></Container>;
}
