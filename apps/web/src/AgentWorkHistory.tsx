import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';
import type { WorkEvent, WorkThread, WorkThreadDetail } from '../../../packages/contracts/src/agent-work';
import { forgetAgentWork, listAgentWork, readAgentWork, sleepAgentWork, type AgentWorkScope } from './agentNetworkApi';
import { safeCode } from './AgentStarter';
import { AgentWorkEntry, eventLabels } from './AgentWorkEntry';
import type { ProjectSummary } from './api';
import { formatDateTime, t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';

const statusText = { active: '进行中', paused: '已暂停', done: '已完成' };
const days = [['', '全部'], ['yesterday', '昨天'], ['today', '今天']];
const privateRead = { retry: false, gcTime: 0, initialPageParam: undefined as string | undefined, refetchInterval: 60_000 };
const when = (date: string) => formatDateTime(date, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

interface HistoryProps {
  agent: RegisteredAgentSummary;
  project?: Pick<ProjectSummary, 'code' | 'name'>;
  projects?: Array<{ code: string; name: string; status: string }>;
  hasProject: boolean;
  day: string;
  setDay: (value: string) => void;
  modelEnabled: boolean;
  onLesson?: (lesson: string) => void;
}

export function AgentWorkHistory({ agent, project, projects, hasProject, day, setDay, modelEnabled, onLesson }: HistoryProps) {
  const client = useQueryClient();
  const code = agent.agent_code;
  const [chosen, setChosen] = useState<{ day: string; code: string }>();
  const [editor, setEditor] = useState<{ thread?: WorkThread }>();
  const [notice, setNotice] = useState('');
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const scope: AgentWorkScope = project ? { project: project.code } : hasProject ? { scope: 'personal' } : {};
  const projectNames = new Map(projects?.filter(p => p.status === 'active').map(p => [p.code, p.name]));
  if (project) projectNames.set(project.code, project.name);
  const key = ['agent-work', agent.owner_user_code, code, scope] as const;
  const filters = { ...scope, day: day || undefined, timezone };
  const list = useInfiniteQuery({
    ...privateRead, queryKey: [...key, 'list', day, timezone],
    queryFn: ({ signal, pageParam }) => listAgentWork(code, filters, pageParam, signal),
    getNextPageParam: page => page.has_more ? page.threads.at(-1)?.thread_code : undefined,
  });
  const threads = list.isSuccess && !list.isPaused ? [...new Map(list.data.pages
    .flatMap(page => page.threads.map(item => [item.thread_code, item] as const))).values()] : [];
  const open = threads.filter(item => item.status !== 'done');
  const selected = threads.find(item => chosen?.day === day && chosen.code === item.thread_code) ??
    (day ? open.length === 1 && !list.hasNextPage ? open[0] : undefined : threads[0]);
  function chooseDay(value: string) {
    setDay(value);
    setChosen(undefined);
    setNotice('');
  }
  async function refresh() {
    await client.invalidateQueries({ queryKey: key });
  }
  function recorded(thread: WorkThread) {
    setEditor(undefined);
    setDay('');
    setChosen({ day: '', code: thread.thread_code });
    setNotice(t('工作记录已保存。'));
    void refresh();
  }

  return <section className="work-log" aria-label={t('工作经历')}>
    <header className="work-toolbar">
      <div>
        <h3>{t('工作时间线')}</h3>
        <p className="ui-help">{project?.name ?? t(hasProject ? '仅个人经历' : '所有可访问的经历')} · {timezone}</p>
      </div>
      <div className="work-filters">
        <div role="group" className="studio-mode" aria-label={t('按日期查看')}>
          {days.map(([value, label]) => <button type="button" key={value} aria-pressed={value === day}
            onClick={() => chooseDay(value)}>{t(label)}</button>)}
        </div>
        <input type="date" aria-label={t('指定日期')} className="form-control" value={day.includes('-') ? day : ''}
          onChange={e => chooseDay(e.target.value)} />
        <button type="button" className="ui-button ui-button-primary" onClick={() => setEditor({})}>{t('新建工作主题')}</button>
      </div>
    </header>
    {hasProject && !project && <p className="ui-help px-5 pb-3">{t('当前项目尚未关联可用的 Agent。这里只能查看和创建个人经历。')}</p>}
    {notice && <p role="status" className="px-5 pb-3 text-sm text-teal-800">{notice}</p>}
    {(list.isError || list.isPaused) && <div className="space-y-2 p-5"><SkillError error={list.error} />
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void list.refetch()}>{t('重试')}</button></div>}
    {list.isPending && !list.isPaused && <p className="work-empty" role="status">{t('正在读取经历…')}</p>}
    {list.isSuccess && !list.isPaused && !threads.length && <div className="work-empty">
      <strong>{t(day ? '这一天没有工作记录' : '记下第一次进展')}</strong>
      <p>{t(day ? '换个日期，或查看全部工作主题。' : '记录做过的事和下一步。睡眠整理会生成可接续的快照。')}</p>
    </div>}
    {threads.length > 0 && <div className="work-columns">
      <div className="work-topics" role="group" aria-label={t('工作主题')}>
        {threads.map(item => <button type="button" key={item.thread_code} aria-pressed={item === selected}
          onClick={() => { setChosen({ day, code: item.thread_code }); setNotice(''); }}>
          <span className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span className="work-state" data-state={item.status}>{t(statusText[item.status])}</span>
            <time dateTime={item.last_event_at}>{when(item.last_event_at)}</time>
          </span>
          <strong className="line-clamp-2">{item.title}</strong>
          <span className="line-clamp-2 text-sm text-slate-600">{item.summary}</span>
          <span className="mt-2 block truncate text-xs text-slate-500" title={item.project_code ?? undefined}>
            {item.host} · {item.project_code ? projectNames.get(item.project_code) || item.project_code : t('个人')}
          </span>
        </button>)}
        {list.hasNextPage && <button type="button" className="ui-context-action" disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}>{t('更多主题')}</button>}
      </div>
      {selected ? <WorkDetail key={selected.thread_code} agentCode={code} owner={agent.owner_user_code} modelEnabled={modelEnabled}
        item={selected} scope={scope} projectNames={projectNames} refresh={refresh} edit={thread => setEditor({ thread })} onLesson={onLesson}
        forgotten={async () => {
          setNotice(t('已遗忘这个主题及其快照。'));
          setChosen(undefined);
          await client.invalidateQueries({ queryKey: [...key, 'list'] });
        }} /> :
        <p className="work-empty">{t(open.length || list.hasNextPage ? '这一天有多个工作主题，请选择要继续的一个。' : '当天的工作都已完成。选择主题可回顾或重新开启。')}</p>}
    </div>}
    {editor && <AgentWorkEntry agentCode={code} thread={editor.thread} projectCode={editor.thread?.project_code ?? project?.code}
      onClose={() => setEditor(undefined)} onRecorded={recorded} />}
  </section>;
}

function WorkDetail({ agentCode, owner, item, scope, projectNames, modelEnabled, refresh, edit, forgotten, onLesson }: {
  projectNames: ReadonlyMap<string, string>;
  agentCode: string; owner: string; item: WorkThread; scope: AgentWorkScope; modelEnabled: boolean;
  refresh: () => Promise<void>; edit: (thread: WorkThread) => void; forgotten: () => Promise<void>; onLesson?: (text: string) => void;
}) {
  const code = item.thread_code;
  const [checked, setChecked] = useState<string>();
  const detail = useInfiniteQuery({
    ...privateRead, queryKey: ['agent-work', owner, agentCode, scope, 'detail', code],
    queryFn: ({ signal, pageParam }) => readAgentWork(agentCode, code, scope, pageParam, signal),
    getNextPageParam: page => page.has_more ? page.events.at(-1)?.event_code : undefined,
  });
  const sleep = useMutation({
    mutationFn: () => sleepAgentWork(agentCode, code), onSuccess: refresh, retry: false, gcTime: 0,
  });
  const forget = useMutation({
    mutationFn: () => forgetAgentWork(agentCode, code), retry: false, gcTime: 0,
    onSuccess: forgotten,
  });
  const page = detail.isSuccess && !detail.isPaused ? detail.data.pages[0] : undefined;
  const events = detail.isSuccess ? detail.data.pages.flatMap(p => p.events) : [];
  const pending = sleep.isPending || forget.isPending;
  const thread = page?.thread;
  if (!page || !thread || thread.thread_code !== code) return <div className="space-y-2 p-5">
    {detail.isPending && !detail.isPaused ? <p role="status">{t('正在读取经历…')}</p> : <>
      <p role="alert" className="text-sm text-rose-700">{t('暂时无法读取此主题，请核对账号和项目权限。')}</p>
      <button type="button" className="ui-button ui-button-secondary" onClick={() => void refresh()}>{t('重试')}</button>
    </>}
  </div>;
  return <article className="work-detail">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h4 className="min-w-0 text-lg font-bold tracking-tight text-slate-900">{thread.title}</h4>
      <button type="button" className="ui-button ui-button-secondary" disabled={pending}
        onClick={() => edit(thread)}>{t(thread.status === 'done' ? '重新开启' : '记录进展')}</button>
    </header>
    <Snapshot page={page} onLesson={onLesson} />
    <div className="flex flex-wrap items-center gap-2">
      <button className="ui-button ui-button-secondary" type="button" disabled={pending || detail.isFetching}
        onClick={async () => { const latest = await detail.refetch(); if (latest.isSuccess) setChecked(formatDateTime(new Date())); }}>
        {t('核对最新变化')}
      </button>
      {safeCode(code) && <CopyCommand command={'tsp agent resume ' + code} copyLabel={t('复制接续命令')} compact />}
      {thread.sleep_pending && <button className="ui-button ui-button-secondary" type="button" disabled={pending}
        onClick={() => sleep.mutate()}>{t(sleep.isPending ? '整理中…' : '立即睡眠整理')}</button>}
    </div>
    <p className="ui-help">{t('在选择了此 Agent 的工作目录运行接续命令，执行前仍需核对本地文件。')}</p>
    {checked && <p role="status" className="text-xs text-teal-800">{t('已核对平台记录')} · {checked}</p>}
    {thread.sleep_pending && <p className="ui-help">{t(modelEnabled
      ? '允许平台模型整理工作摘要。未启用模型或调用失败时使用规则。'
      : '使用规则整理，不调用模型。')}</p>}
    <SkillError error={sleep.error || forget.error} />
    {!scope.scope && !scope.project && thread.project_code && !!page.related?.length &&
      <RelatedWork page={page} agentCode={agentCode} owner={owner} projectNames={projectNames} />}
    <h5 className="border-t border-slate-100 pt-4 text-sm font-semibold">{t('工作事件')} · {thread.event_count}</h5>
    <ol className="work-events">
      {events.map(event => <EventRow key={event.event_code} event={event} />)}
    </ol>
    <div className="flex flex-wrap items-center justify-between gap-2">
      {detail.hasNextPage && <button type="button" className="ui-context-action" disabled={detail.isFetching}
        onClick={() => void detail.fetchNextPage()}>{t('更早的记录')}</button>}
      <button type="button" className="ml-auto text-xs text-rose-700 hover:underline" disabled={pending} onClick={() => {
        if (window.confirm(t('永久删除「{title}」的全部事件和快照？此操作无法撤销。', { title: thread.title }))) forget.mutate();
      }}>{t('遗忘此主题')}</button>
    </div>
  </article>;
}

function RelatedWork({ page, agentCode, owner, projectNames }: {
  page: WorkThreadDetail; agentCode: string; owner: string; projectNames: ReadonlyMap<string, string>;
}) {
  const [chosen, setChosen] = useState<string>();
  const related = (page.related ?? []).filter(item => item.project_code && item.project_code !== page.thread.project_code &&
    safeCode(item.project_code) && safeCode(item.thread_code) && item.thread_code !== page.thread.thread_code);
  if (!related.length) return null;
  return <section className="space-y-2">
    <h5 className="text-sm font-semibold">{t('其他项目的相关经历')}</h5>
    {related.map(item => <div key={item.thread_code} className="rounded-xl border border-slate-200">
      <button type="button" className="flex w-full flex-wrap items-baseline justify-between gap-1 px-4 py-3 text-left hover:bg-slate-50"
        aria-expanded={chosen === item.thread_code} onClick={() => setChosen(chosen === item.thread_code ? undefined : item.thread_code)}>
        <span className="text-sm font-medium text-indigo-800">{item.title}</span>
        <span className="text-xs text-slate-500" title={item.project_code ?? undefined}>
          {t(item.reason === 'git' ? '同一提交' : '同一关联标识')} · {projectNames.get(item.project_code ?? '') || item.project_code}
          <span className="ml-2" aria-hidden="true">{chosen === item.thread_code ? '−' : '+'}</span>
        </span>
      </button>
      {chosen === item.thread_code && item.project_code && <RelatedSnapshot agentCode={agentCode} owner={owner}
        code={item.thread_code} project={item.project_code} />}
    </div>)}
  </section>;
}

function RelatedSnapshot({ agentCode, owner, code, project }: { agentCode: string; owner: string; code: string; project: string }) {
  const preview = useQuery({
    queryKey: ['agent-work', owner, agentCode, { project }, 'preview', code],
    queryFn: ({ signal }) => readAgentWork(agentCode, code, { project }, undefined, signal),
    retry: false, gcTime: 0, refetchInterval: 60_000,
  });
  const page = preview.isSuccess && !preview.isPaused && preview.data.thread.thread_code === code &&
    preview.data.thread.project_code === project ? preview.data : undefined;
  if (page) return <Snapshot page={page} />;
  return <p role="status" className="ui-help px-4 pb-3">
    {t(preview.isPending && !preview.isPaused ? '正在读取经历…' : '暂时无法读取此主题，请核对账号和项目权限。')}
  </p>;
}

function WorkItems({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  const list = (values: string[]) => <ul className="list-disc space-y-0.5 pl-4 marker:text-indigo-400">
    {values.map((text, i) => <li key={i}>{text}</li>)}
  </ul>;
  const rest = items.slice(5);
  return <div className="min-w-0 space-y-1">
    <h6 className="text-xs font-semibold text-slate-500">{title}</h6>
    {list(items.slice(0, 5))}
    {rest.length > 0 && <details className="group space-y-1">
      <summary className="cursor-pointer text-xs font-medium text-indigo-800">
        <span className="group-open:hidden">{t('展开剩余 {count} 项', { count: rest.length })}</span>
        <span className="hidden group-open:inline">{t('收起清单')}</span>
      </summary>
      {list(rest)}
    </details>}
  </div>;
}

function Snapshot({ page, onLesson }: { page: WorkThreadDetail; onLesson?: (text: string) => void }) {
  const { thread, changes } = page;
  const snapshot = thread.checkpoint;
  return <div className="work-snapshot">
    <header className="flex flex-wrap items-center justify-between gap-2 text-xs text-indigo-900">
      <span className="font-semibold">{t(snapshot ? '睡眠快照' : '最新进展')}</span>
      {snapshot && <span>{t(snapshot.source === 'model' ? '平台模型' : '规则整理')} · {when(snapshot.created_at)}</span>}
    </header>
    <p>{snapshot?.summary || thread.summary}</p>
    {changes.project_changed && <p className="rounded-md bg-amber-50 p-2 text-amber-900" role="status">
      {t('项目快照已变化，请重新核对相关任务和决策。')} {changes.checkpoint_snapshot ?? '—'} → {changes.current_snapshot ?? '—'}
    </p>}
    {changes.new_events > 0 && <p className="text-xs font-medium text-amber-800">
      {t('还有 {count} 条记录待整理。', { count: changes.new_events })} {snapshot && thread.summary !== snapshot.summary && thread.summary}
    </p>}
    {snapshot && <>
      {snapshot.next_step && <p><strong>{t('下一步')}</strong> · {snapshot.next_step}</p>}
      {(snapshot.completed.length > 0 || snapshot.pending.length > 0) && <div className={snapshot.completed.length && snapshot.pending.length ? 'grid gap-3 sm:grid-cols-2' : ''}>
        <WorkItems title={t('已完成')} items={snapshot.completed} />
        <WorkItems title={t('待办事项')} items={snapshot.pending} />
      </div>}
      {!!snapshot.pending_omitted && <p className="text-sm text-indigo-800">
        {t('另有 {count} 项待办。完成上面的事项并整理后，会依次补上。', { count: snapshot.pending_omitted })}
      </p>}
      <WorkItems title={t('文件、版本或测试引用')} items={snapshot.artifacts} />
      {snapshot.lessons.length > 0 && <div>
        <h6 className="mb-1 text-xs font-semibold text-slate-500">{t('候选经验')}</h6>
        {snapshot.lessons.map((lesson, index) => <div className="flex flex-wrap items-baseline gap-x-3" key={index}>
          <p>{lesson}</p>
          {onLesson && !thread.project_code && <button type="button" className="text-xs font-medium text-indigo-800 hover:underline"
            onClick={() => onLesson(lesson)}>{t('写入约定草稿')}</button>}
        </div>)}
      </div>}
      <WorkItems title={t('已被替代')} items={snapshot.superseded} />
    </>}
  </div>;
}

function EventRow({ event }: { event: WorkEvent }) {
  return <li>
    <div className="flex flex-wrap items-center gap-x-3 text-xs text-slate-500">
      <strong className="text-slate-800">{t(event.activity_only ? '客户端活动' : eventLabels[event.kind])}</strong>
      <span>{event.host}</span><time dateTime={event.occurred_at}>{formatDateTime(event.occurred_at)}</time>
    </div>
    <p className="mt-1 whitespace-pre-line">{event.summary}</p>
    {(event.next_step || !!event.artifacts.length || !!event.completed.length || !!event.pending.length) &&
      <details className="mt-1 space-y-2">
        <summary className="cursor-pointer text-xs font-medium text-indigo-800">{t('进度与证据')}</summary>
        <WorkItems title={t('已完成')} items={event.completed} />
        <WorkItems title={t('待办事项')} items={event.pending} />
        <WorkItems title={t('文件、版本或测试引用')} items={event.artifacts} />
        {event.next_step && <p>{t('下一步')} · {event.next_step}</p>}
      </details>}
  </li>;
}
