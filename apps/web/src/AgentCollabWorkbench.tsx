import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useState, type FormEvent } from 'react';
import type {
  A2ACollabScope, A2AThreadStatus, AgentInboundPolicy, CollabCitation, CollabDelegationMeta,
  CollabMessageItem, CollabThreadDetail, CollabThreadSummary, ResolveDelegationGateInput,
} from '../../../packages/contracts/src/agent-network';
import {
  agentCollabKey, agentFleetKey, createThreadRuling, getCollabThread, listCollabThreads,
  listRegisteredAgents, resolveDelegationGate, updateRegisteredAgent,
} from './agentNetworkApi';
import { AgentCollabContext, collabFieldClass, collabQuietButton, type RefreshCollab } from './AgentCollabContext';
import { agentHarnessLabels, agentInboundPolicyLabels, agentProfileLabels, AgentInboundPolicyOptions } from './AgentRegistrationFields';
import type { AuthUser, ProjectSummary } from './api';
import { formatDateTime, t } from './i18n';
import { SkillError } from './SkillShared';
import { useLocale } from './useLocale';
import { WorkspaceDialog } from './WorkspaceDialog';
import { navigateWorkspace } from './workspaceNavigation';
import { agentCollabWorkspacePath, taskWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

const scopes = [
  { value: 'all', label: '全部记录' },
  { value: 'pending', label: '🔔 待我处理' },
  { value: 'public', label: '🌐 项目公开' },
  { value: 'private', label: '🔒 内部对话' },
] as const;

const threadStatus: Record<A2AThreadStatus, string> = {
  active: '进行中', awaiting_gate: '待委派审批', awaiting_ruling: '待人工裁决',
  completed: '已完成', rejected: '已拒绝', expired: '已过期',
};

const delegationKind: Record<CollabDelegationMeta['task_kind'], string> = {
  readonly_consult: '只读咨询', write_delegation: '写入委派',
  upstream_drift: '上游修订变更', excerpt_publish: '结论摘录',
};

const rulingPresets = [
  { label: '采纳方案 A', content: '采纳方案 A，请按该方案继续并记录验证结果。' },
  { label: '采纳方案 B', content: '采纳方案 B，请按该方案继续并记录验证结果。' },
  { label: '补充验证', content: '请先补充验证证据，再提交供人工复核。' },
] as const;

const platformMessages = ['平台已批准并放行委派。', '平台已拒绝委派。', '协作请求已取消。'];
const adoptionArtifactTitles = ['采纳回执', '任务证据', '议题提案', '项目经验'];

interface AgentCollabProps {
  user: AuthUser;
  project?: ProjectSummary;
  route: WorkspaceRoute;
}

export function AgentCollabWorkbench(props: AgentCollabProps) {
  return <AgentCollab key={props.user.code} {...props} />;
}

function AgentCollab({ user, project, route }: AgentCollabProps) {
  useLocale();
  const queryClient = useQueryClient();
  const [boundaryVisible, setBoundaryVisible] = useState(true);
  const [contextOpen, setContextOpen] = useState(true);
  const scope = route.agentCollabScope ?? (route.taskCode ? 'public' : 'all');
  const q = route.agentCollabSearch;
  const projectCode = project?.code ?? route.projectCode;
  const listProject = scope === 'private' ? undefined : projectCode;
  const taskCode = scope === 'private' ? undefined : route.taskCode;
  const list = useQuery({
    queryKey: [...agentCollabKey(user.code), 'list', scope, listProject, taskCode, q],
    queryFn: ({ signal }) => listCollabThreads({ scope, project: listProject, task: taskCode, q }, signal),
    enabled: scope !== 'public' || !!projectCode,
    gcTime: 0,
    refetchInterval: 30_000,
  });
  const threads = list.isSuccess ? list.data.filter(thread => matchesContext(thread, scope, user.code, projectCode, taskCode)) : [];
  const firstThread = threads[0]?.thread_code;
  const selectedCode = route.agentThreadCode ?? firstThread;
  const detailKey = [...agentCollabKey(user.code), 'detail', projectCode, selectedCode];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => getCollabThread(selectedCode ?? '', signal),
    enabled: !!selectedCode && (scope !== 'public' || !!projectCode),
    gcTime: 0,
    refetchInterval: 30_000,
  });
  const thread = detail.data && !detail.isError && matchesContext(detail.data, scope, user.code, projectCode, taskCode) ? detail.data : undefined;
  const firstThreadPath = firstThread && agentCollabWorkspacePath(route, { scope, taskCode, q, threadCode: firstThread });

  useEffect(() => {
    if (!route.agentThreadCode && firstThreadPath) navigateWorkspace(firstThreadPath, { replace: true });
  }, [firstThreadPath, route.agentThreadCode]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const searchTerm = String(new FormData(event.currentTarget).get('q') ?? '').trim();
    navigateWorkspace(agentCollabWorkspacePath(route, { scope, taskCode, q: searchTerm || undefined }));
  }

  const refresh: RefreshCollab = updated => {
    if (updated && queryClient.getQueryCache().find({ queryKey: detailKey, exact: true })?.getObserversCount()) {
      const key = updated.thread_code === selectedCode ? detailKey : [...agentCollabKey(user.code), 'excerpt', updated.thread_code];
      queryClient.setQueryData(key, updated);
    }
    return queryClient.invalidateQueries({ queryKey: agentCollabKey(user.code) });
  };

  return <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-slate-50 text-slate-900 [scroll-padding-top:4rem] lg:overflow-hidden">
    {boundaryVisible && <div className="flex shrink-0 items-start justify-between gap-3 border-b border-cyan-200 bg-cyan-50 px-4 py-2.5 text-xs leading-5 text-cyan-950 sm:px-5">
      <p><strong>{t('本地宿主与 Web 协作')}</strong><span className="ml-2">{t('在本地宿主实时指挥自己的 Agent。Web 用于观察协作，异步审批、裁决和便签写入平台信箱。')}</span></p>
      <button type="button" className="shrink-0 rounded px-2 font-semibold hover:bg-cyan-100" onClick={() => setBoundaryVisible(false)} aria-label={t('关闭协作提示')}>×</button>
    </div>}
    <div className="flex flex-none flex-col lg:min-h-0 lg:flex-1 lg:flex-row">
      <aside aria-label={t('协作会话')} className="flex shrink-0 flex-col border-b border-slate-200 bg-white lg:w-64 lg:border-r lg:border-b-0 xl:w-72">
        <div className="shrink-0 space-y-3 border-b border-slate-200 p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="text-base font-bold">{t('协作记录')}</h1>
            <span className="max-w-full truncate text-xs text-slate-500">{project?.name ?? (projectCode || t('个人空间'))}</span>
          </div>
          <form key={q ?? ''} role="search" onSubmit={search} className="flex gap-2">
            <input className={`${collabFieldClass} !mt-0 !py-1.5`} name="q" type="search" defaultValue={q} maxLength={200}
              placeholder={t('搜索会话标题或内容')} aria-label={t('搜索协作会话')} />
            <button type="submit" className={`${collabQuietButton} shrink-0 whitespace-nowrap`}>{t('搜索')}</button>
          </form>
          <nav aria-label={t('协作范围筛选')} className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
            {scopes.map(option => {
              const label = t(option.label);
              const className = 'rounded-md px-2 py-1.5 text-center text-xs font-semibold';
              if (option.value === 'public' && !projectCode) return <span key={option.value} className={`${className} text-slate-400`} aria-disabled="true" title={t('请先选择项目')}>{label}</span>;
              return <a key={option.value} href={agentCollabWorkspacePath(route, { scope: option.value, taskCode: option.value === 'private' ? undefined : taskCode, q })}
                aria-current={scope === option.value ? 'page' : undefined}
                className={`${className} ${scope === option.value ? 'bg-white text-cyan-800 shadow-sm' : 'text-slate-600 hover:bg-white/65'}`}>{label}</a>;
            })}
          </nav>
          {taskCode && <div className="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-cyan-50 px-2.5 py-1.5 text-xs text-cyan-900">
            <span>{t('任务筛选')} <code className="break-all">{taskCode}</code></span>
            <a href={agentCollabWorkspacePath(route, { scope, q })} className="font-semibold underline-offset-2 hover:underline">{t('清除')}</a>
          </div>}
        </div>
        <div className="min-h-0 max-h-60 overflow-y-auto px-2.5 py-2 lg:max-h-none lg:flex-1">
          {scope === 'public' && !projectCode && <p className="p-2 text-sm text-slate-600">{t('请先选择项目')}</p>}
          {list.isLoading && <p role="status" className="p-2 text-sm text-slate-500">{t('正在读取协作会话…')}</p>}
          {list.isError && <div className="space-y-2 p-2"><SkillError error={list.error} /><button type="button" className={collabQuietButton} onClick={() => void list.refetch()}>{t('重试')}</button></div>}
          {list.isSuccess && !threads.length && <p className="p-2 text-sm text-slate-600">{t('没有匹配的协作会话。')}</p>}
          <ul className="space-y-1">
            {threads.map(item => <li key={item.thread_code}>
              <ThreadListItem thread={item} selected={item.thread_code === selectedCode}
                href={agentCollabWorkspacePath(route, { scope, taskCode, q, threadCode: item.thread_code })} />
            </li>)}
          </ul>
        </div>
      </aside>
      {thread ? <Timeline key={JSON.stringify([projectCode, thread.thread_code])} thread={thread} user={user} project={project} refresh={refresh}
        contextOpen={contextOpen} toggleContext={() => setContextOpen(open => !open)} /> : <section className="grid min-h-64 flex-1 place-items-center p-4 text-center text-sm text-slate-500">
        {detail.isError ? <div className="max-w-sm space-y-2"><SkillError error={detail.error} /><button type="button" className={collabQuietButton} onClick={() => void detail.refetch()}>{t('重试')}</button></div>
          : <p role="status">{t(detail.isFetching ? '正在读取时间线…' : detail.data ? '此会话不在当前协作范围内。' : '选择一条协作会话查看时间线。')}</p>}
      </section>}
    </div>
  </main>;
}

function matchesContext(thread: CollabThreadSummary, scope: A2ACollabScope, userCode: string, projectCode?: string, taskCode?: string) {
  if (scope === 'private' && thread.visibility !== 'private') return false;
  if (scope === 'public' && thread.visibility !== 'public') return false;
  if (thread.visibility === 'private' && thread.owner_user_code !== userCode) return false;
  if (scope !== 'private' && projectCode && thread.project_code !== projectCode) return false;
  return !taskCode || thread.task_code === taskCode;
}

function ThreadListItem({ thread, selected, href }: { thread: CollabThreadSummary; selected: boolean; href: string }) {
  const pending = thread.status === 'awaiting_gate' || thread.status === 'awaiting_ruling';
  return <a href={href} aria-current={selected ? 'true' : undefined}
    className={`block rounded-xl border px-3 py-2.5 ${selected ? 'border-cyan-200 bg-cyan-50/70' : 'border-transparent hover:border-slate-200 hover:bg-slate-50'}`}>
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-semibold">
      <VisibilityBadge visibility={thread.visibility} />
      <span className={`rounded-full px-2 py-0.5 ${pending ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-600'}`}>{t(threadStatus[thread.status])}</span>
    </div>
    <h2 className="mt-1.5 line-clamp-2 break-words text-sm font-bold text-slate-900">{thread.title}</h2>
    {thread.last_message_preview && <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-slate-600">{thread.last_message_preview}</p>}
    <div className="mt-1.5 flex flex-wrap justify-between gap-x-2 text-[11px] text-slate-500">
      {thread.task_code && <code className="break-all">{thread.task_code}</code>}
      <time dateTime={thread.updated_at}>{formatDateTime(thread.updated_at)}</time>
    </div>
  </a>;
}

function VisibilityBadge({ visibility, detailed = false }: { visibility: CollabThreadSummary['visibility']; detailed?: boolean }) {
  const label = detailed ? (visibility === 'private' ? '🔒 个人协同域 · 仅本人可见' : '🌐 项目公开协作')
    : visibility === 'private' ? '仅本人可见' : '项目公开';
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${visibility === 'private' ? 'bg-indigo-100 text-indigo-800' : 'bg-cyan-100 text-cyan-900'}`}>
    {t(label)}
  </span>;
}

function Timeline({ thread, user, project, contextOpen, toggleContext, refresh }: {
  thread: CollabThreadDetail; user: AuthUser; project?: ProjectSummary; contextOpen: boolean; toggleContext: () => void;
  refresh: RefreshCollab;
}) {
  const [citation, setCitation] = useState<CollabCitation>();
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteReceipt, setNoteReceipt] = useState<string>();
  const [rulingReceipt, setRulingReceipt] = useState<string>();
  const [protocol, setProtocol] = useState(false);
  const [highlight, setHighlight] = useState<string>();
  const queryClient = useQueryClient();
  const pendingGate = thread.messages.find(message => message.delegation?.gate_status === 'pending' && message.delegation.can_viewer_decide_gate);
  const pendingRuling = thread.status === 'awaiting_ruling' && thread.can_viewer_ruling;
  const rulingMessage = pendingRuling ? [...thread.messages].reverse().find(message => message.kind === 'agent_message')?.message_code : rulingReceipt;
  const pendingId = useId();
  const rulingId = `${pendingId}-ruling`;
  const refreshPolicy = () => Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: agentFleetKey(user.code) })]);
  const senders = new Map(thread.topology.nodes.map(node => [node.agent_code, node.owner_display_name]));
  const fleet = useQuery({
    queryKey: [...agentFleetKey(user.code), 'gate-policy'],
    queryFn: ({ signal }) => listRegisteredAgents(undefined, signal),
    enabled: thread.messages.some(({ delegation }) => delegation?.gate_status === 'pending'
      && delegation.can_viewer_decide_gate && delegation.target_owner_user_code === user.code),
    gcTime: 0,
  });
  const linkedTask = thread.linked_task?.task_code ?? thread.task_code;
  const highlightLabel = thread.topology.nodes.find(node => node.agent_code === highlight)?.handle;

  function jumpTo(id: string) {
    const target = document.getElementById(id);
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target?.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' });
    target?.focus({ preventScroll: true });
  }

  function setAgentHighlight(code?: string) {
    const next = highlight === code ? undefined : code;
    setHighlight(next);
    const first = next && thread.messages.find(message => message.sender_agent_code === next);
    if (first) document.getElementById(messageId(first.message_code))?.scrollIntoView({ block: 'nearest' });
  }

  const ruling = pendingRuling ? <RulingCard key={rulingMessage} id={rulingId} code={thread.thread_code} refresh={refresh}
    onSaved={() => setRulingReceipt(rulingMessage ?? '')} /> : rulingReceipt !== undefined && <RulingReceipt id={rulingId} />;

  return <>
    <section aria-label={t('协作时间线')} className="flex min-w-0 flex-col bg-white lg:min-h-0 lg:flex-1">
      <header className="shrink-0 border-b border-slate-200 px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-56">
            <VisibilityBadge visibility={thread.visibility} detailed />
            <h2 className="mt-1 break-words text-lg font-bold leading-6">{thread.title}</h2>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {thread.can_viewer_ruling && <button type="button" className={collabQuietButton} onClick={() => setNoteOpen(true)}>{t('+ 留异步便签')}</button>}
            <button type="button" className={collabQuietButton} aria-pressed={protocol} onClick={() => setProtocol(open => !open)}>{t('A2A 协议元数据')}</button>
            <button type="button" className={collabQuietButton} aria-expanded={contextOpen} onClick={toggleContext}>{t(contextOpen ? '收起侧栏' : '展开拓扑侧栏')}</button>
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 break-all text-xs text-slate-600">
          {linkedTask && <span>{t('关联任务')} {thread.project_code ? <a className="font-semibold text-cyan-800 hover:underline" href={taskWorkspacePath(thread.project_code, linkedTask)}>{linkedTask}</a> : <code>{linkedTask}</code>}</span>}
          <span>A2A Context <code className="text-slate-800">{thread.a2a_context_id}</code></span>
          {thread.base_snapshot !== null && <span>{t('基线快照 #{revision}', { revision: thread.base_snapshot })}</span>}
          {highlightLabel && <button type="button" onClick={() => setHighlight(undefined)} className="font-semibold text-cyan-800 hover:underline">{t('清除 {agent} 高亮', { agent: highlightLabel })}</button>}
        </div>
        {noteReceipt && <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-emerald-800">
          {t('异步便签已写入线程信箱。')}
          <button type="button" className={collabQuietButton} onClick={() => jumpTo(messageId(noteReceipt))}>{t('定位到便签 ↓')}</button>
        </div>}
      </header>
      <div className="bg-slate-50/90 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:[scroll-padding-top:4rem]">
        {(pendingGate || pendingRuling) && <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950 sm:px-5">
          <span className="font-semibold">{pendingGate ? t('有委派请求等待你的决定。') : t('Agent 方案出现分歧，等待人工裁决。')}</span>
          <div className="flex flex-wrap gap-2">
            {pendingGate && <button type="button" className={collabQuietButton} onClick={() => jumpTo(messageId(pendingGate.message_code))}>{t('定位到请求卡 ↓')}</button>}
            {pendingRuling && <button type="button" className={collabQuietButton} onClick={() => jumpTo(rulingId)}>{t('定位到裁决卡 ↓')}</button>}
          </div>
        </div>}
        <div className="space-y-3 p-4 sm:p-5">
          {thread.visibility === 'private' && <p className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs leading-5 text-indigo-900">{t('这段对话仅本人可见。只有你确认发布的结论摘录会进入项目。')}</p>}
          {thread.same_principal_self_check && <p className="rounded-lg border border-cyan-200 bg-cyan-50 px-3 py-2 text-xs leading-5 text-cyan-950">{t('同主体多 Agent 自检记录 · 不替代正式跨成员独立验收')}</p>}
          {thread.messages.map(message => <Fragment key={message.message_code}>
            <TimelineMessage message={message} owner={message.sender_agent_code ? senders.get(message.sender_agent_code) : undefined}
              highlighted={!!highlight && highlight === message.sender_agent_code} protocol={protocol} onCitation={setCitation}>
              {message.delegation && <GateCard messageCode={message.message_code} delegation={message.delegation} refresh={refresh} refreshPolicy={refreshPolicy}
                editable={message.delegation.target_owner_user_code === user.code}
                policy={fleet.data?.find(agent => agent.agent_code === message.delegation?.target_agent_code)?.inbound_policy} />}
            </TimelineMessage>
            {rulingMessage === message.message_code && ruling}
          </Fragment>)}
          {!thread.messages.length && <p className="text-sm text-slate-500">{t('此会话暂无消息。')}</p>}
          {!rulingMessage && ruling}
        </div>
      </div>
    </section>
    {contextOpen && <AgentCollabContext thread={thread} userCode={user.code} project={project} highlighted={highlight}
      onHighlight={setAgentHighlight} refresh={refresh} />}
    {citation && <WorkspaceDialog id={`${pendingId}-source`} title={t('查看来源引用')} description={citation.label} onClose={() => setCitation(undefined)}>
      <code className="block break-all text-xs text-cyan-900">{citation.source_citation}</code>
      {citation.excerpt && <blockquote className="mt-3 whitespace-pre-wrap break-words rounded-r-lg border-l-2 border-cyan-500 bg-slate-50 p-3 text-sm leading-6 text-slate-800">{citation.excerpt}</blockquote>}
    </WorkspaceDialog>}
    {noteOpen && <NoteDialog code={thread.thread_code} onClose={() => setNoteOpen(false)} refresh={refresh}
      onSaved={detail => setNoteReceipt([...detail.messages].reverse().find(message => message.kind === 'human_note' && message.sender_user_code === user.code)?.message_code)} />}
  </>;
}

function messageId(code: string) { return `collab-message-${code}`; }

function TimelineMessage({ message, owner, highlighted, protocol, onCitation, children }: {
  message: CollabMessageItem; owner?: string; highlighted: boolean; protocol: boolean; onCitation: (citation: CollabCitation) => void; children?: React.ReactNode;
}) {
  const human = message.kind === 'human_ruling' || message.kind === 'human_note';
  const system = message.kind === 'system_event';
  const content = system && message.sender_user_code === null && platformMessages.includes(message.content) ? t(message.content) : message.content;
  const artifactTitle = system && message.artifact_title && message.protocol_meta?.startsWith('adopt.') && adoptionArtifactTitles.includes(message.artifact_title)
    ? t(message.artifact_title) : message.artifact_title;
  const style = highlighted ? 'border-cyan-500 bg-cyan-50 ring-1 ring-cyan-400'
    : human ? 'border-amber-200 bg-amber-50/55' : system ? 'border-slate-200 bg-slate-100' : 'border-slate-200 bg-white';
  return <article id={messageId(message.message_code)} tabIndex={-1} aria-live={human ? 'polite' : undefined}
    className={`min-w-0 rounded-xl border shadow-sm focus-visible:ring-2 focus-visible:ring-cyan-500 ${style}`}>
    <div className="p-3.5 sm:p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <span className="max-w-full break-words font-bold text-slate-900">{owner || message.sender_display_name || t(system ? '平台事件' : '会话成员')}</span>
          {message.sender_agent_handle && <span title={message.sender_display_name} className="max-w-full break-words rounded-full bg-cyan-50 px-2 py-0.5 font-semibold text-cyan-900 ring-1 ring-inset ring-cyan-200">
            {message.sender_agent_handle}{message.sender_harness_kind && ` · ${t(agentHarnessLabels[message.sender_harness_kind])}`}
          </span>}
          {message.sender_profile && <span className="rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-700">{t(agentProfileLabels[message.sender_profile])}</span>}
          {human && <span className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-950">{t(message.kind === 'human_ruling' ? '人工裁决' : '异步便签')}</span>}
        </div>
        <div className="flex flex-wrap gap-x-2 text-[11px] text-slate-600">
          <time dateTime={message.created_at}>{formatDateTime(message.created_at)}</time>
          {message.base_snapshot !== null && <span>{t('基线快照 #{revision}', { revision: message.base_snapshot })}</span>}
        </div>
      </div>
      <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-slate-800">{content}</p>
      {message.artifact_code && <details className="mt-3 rounded-lg border border-slate-200 bg-slate-50 text-xs">
        <summary className="cursor-pointer break-words px-3 py-2 font-semibold text-slate-700">{artifactTitle || t('查看附带产物片段')}</summary>
        <pre className="max-h-72 overflow-auto rounded-b-lg bg-slate-950 p-3 text-slate-100"><code>{message.artifact_code}</code></pre>
      </details>}
      {message.citations.length > 0 && <div className="mt-3 flex flex-wrap gap-1.5">
        {message.citations.map((citation, index) => <button key={`${citation.source_citation}-${index}`} type="button" onClick={() => onCitation(citation)}
          className="max-w-full break-words rounded-full border border-cyan-200 bg-cyan-50 px-2.5 py-1 text-left text-xs font-semibold text-cyan-900 hover:bg-cyan-100">{citation.label}</button>)}
      </div>}
      {protocol && (message.protocol_meta || message.delegation) && <div className="mt-3 space-y-1 whitespace-pre-wrap break-all rounded-lg bg-slate-100 p-2.5 font-mono text-xs text-slate-700">
        {message.delegation && <p>A2A Task <code>{message.delegation.a2a_task_code}</code></p>}
        {message.protocol_meta && <p>{message.protocol_meta}</p>}
      </div>}
    </div>
    {children}
  </article>;
}

function GateCard({ messageCode, delegation, editable, policy, refresh, refreshPolicy }: {
  messageCode: string; delegation: CollabDelegationMeta; editable: boolean; policy?: AgentInboundPolicy;
  refresh: RefreshCollab; refreshPolicy: () => Promise<unknown>;
}) {
  const id = useId();
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);
  const decision = useMutation({
    mutationFn: (input: ResolveDelegationGateInput) => resolveDelegationGate(messageCode, input),
    onSuccess: refresh,
    gcTime: 0,
  });
  const changePolicy = useMutation({
    mutationFn: (value: AgentInboundPolicy) => updateRegisteredAgent(delegation.target_agent_code, { inbound_policy: value }),
    onSuccess: async () => { setPolicyOpen(false); setPolicySaved(true); await refreshPolicy(); },
    gcTime: 0,
  });
  const status = delegation.gate_status;
  const receipt = status === 'approved' || status === 'rejected';
  const rejectedByPlatform = !!delegation.gate_decided_at;
  const tone = status === 'pending' ? 'border-amber-200 bg-amber-50 text-amber-950'
    : status === 'approved' ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
      : status === 'rejected' ? 'border-rose-200 bg-rose-50 text-rose-950' : 'border-slate-200 bg-slate-50 text-slate-800';

  return <section className={`space-y-2 rounded-b-xl border-t px-3.5 py-3 text-xs sm:px-4 ${tone}`}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="break-words font-bold">{t(delegationKind[delegation.task_kind])} <span aria-hidden="true">→</span> {delegation.target_agent_handle}</span>
      {status === 'pending' && <span>{t('等待审批，委派尚未投递。')}</span>}
      {status === 'pending' && policy && <span>{t('当前规则')} · {t(agentInboundPolicyLabels[policy])}</span>}
    </div>
    {status === 'pending' && delegation.can_viewer_decide_gate && <>
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" aria-label={t('批准放行')} disabled={decision.isPending || changePolicy.isPending} className="rounded-lg bg-emerald-700 px-3 py-1.5 font-semibold text-white hover:bg-emerald-800 disabled:opacity-60"
          onClick={() => decision.mutate({ decision: 'approve', note: note.trim() || undefined })}><span aria-hidden="true" className="mr-1">✅</span>{t('批准放行')}</button>
        <button type="button" aria-label={t('拒绝')} disabled={decision.isPending || changePolicy.isPending} className="rounded-lg border border-rose-300 bg-white px-3 py-1.5 font-semibold text-rose-800 hover:bg-rose-50 disabled:opacity-60"
          onClick={() => decision.mutate({ decision: 'reject', note: note.trim() || undefined })}><span aria-hidden="true" className="mr-1">✋</span>{t('拒绝')}</button>
        <button type="button" aria-expanded={noteOpen} aria-controls={`${id}-note`} className={collabQuietButton} onClick={() => setNoteOpen(open => !open)}>{t(noteOpen ? '收起说明' : '+ 附一句约束说明')}</button>
        {editable && <div className="relative ml-auto" onKeyDown={event => { if (event.key === 'Escape') setPolicyOpen(false); }}>
          <button type="button" aria-expanded={policyOpen} aria-controls={`${id}-policy`} className={collabQuietButton}
            disabled={decision.isPending || changePolicy.isPending} onClick={() => setPolicyOpen(open => !open)}>{t('⚙ 调整默认规则 ▾')}</button>
          {policyOpen && <form id={`${id}-policy`} onSubmit={event => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get('policy') as AgentInboundPolicy;
            changePolicy.mutate(value);
          }} className="absolute right-0 top-full z-20 mt-1 w-64 max-w-[calc(100vw-3rem)] space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-slate-900 shadow-lg">
            <label className="block font-semibold">{t('接单规则')}
              <select name="policy" className={collabFieldClass} defaultValue={policy ?? ''} required disabled={changePolicy.isPending}>
                <option value="" disabled>{t('选择接单规则')}</option>
                <AgentInboundPolicyOptions />
              </select>
            </label>
            <SkillError error={changePolicy.error} />
            <button type="submit" className="ui-button ui-button-primary" disabled={changePolicy.isPending}>{t('保存规则')}</button>
          </form>}
        </div>}
      </div>
      {noteOpen && <label id={`${id}-note`} className="block font-semibold">{t('放行约束或拒绝理由（可选）')}
        <input className={collabFieldClass} value={note} onChange={event => setNote(event.target.value)} maxLength={500} disabled={decision.isPending} />
      </label>}
      <SkillError error={decision.error} />
      {policySaved && <p role="status">{t('接单规则已更新。')}</p>}
    </>}
    {receipt && <div role="status" className="flex flex-wrap gap-x-2 gap-y-1">
      <strong>{t(status === 'approved' ? '已批准，委派已投递至分身收件箱。' : rejectedByPlatform ? '已由平台代为回绝。' : '委派已结束。')}</strong>
      {delegation.gate_note && <span className="break-words">{delegation.gate_note}</span>}
      {delegation.gate_decided_at && <time dateTime={delegation.gate_decided_at}>{formatDateTime(delegation.gate_decided_at)}</time>}
    </div>}
  </section>;
}

function RulingReceipt({ id }: { id: string }) {
  return <div id={id} tabIndex={-1} role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-950">{t('人工裁决已写入线程信箱。')}</div>;
}

function RulingCard({ id, code, onSaved, refresh }: { id: string; code: string; onSaved: () => void; refresh: RefreshCollab }) {
  const [content, setContent] = useState('');
  const save = useMutation({ mutationFn: (value: string) => createThreadRuling(code, { kind: 'ruling', content: value }),
    onSuccess: detail => { onSaved(); return refresh(detail); }, gcTime: 0 });
  if (save.isSuccess) return <RulingReceipt id={id} />;

  return <form id={id} tabIndex={-1} className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 focus-visible:ring-2 focus-visible:ring-amber-600"
    onSubmit={event => { event.preventDefault(); if (content.trim()) save.mutate(content.trim()); }}>
    <h3 className="text-sm font-bold text-amber-950">{t('待人工裁决')}</h3>
    <p className="text-xs text-amber-900">{t('裁决会写入线程信箱，供参与分身下一轮读取。')}</p>
    <div className="flex flex-wrap gap-1.5">
      {rulingPresets.map(preset => <button key={preset.label} type="button" className={collabQuietButton} disabled={save.isPending}
        onClick={() => setContent(t(preset.content))}>{t(preset.label)}</button>)}
    </div>
    <label className="block text-xs font-semibold text-amber-950">{t('裁决内容')}
      <textarea className={collabFieldClass} rows={2} value={content} required maxLength={4000} disabled={save.isPending} onChange={event => setContent(event.target.value)} />
    </label>
    <SkillError error={save.error} />
    <button type="submit" className="ui-button ui-button-primary" disabled={save.isPending || !content.trim()}>{t('发布裁决便签')}</button>
  </form>;
}

function NoteDialog({ code, onClose, onSaved, refresh }: { code: string; onClose: () => void; onSaved: (detail: CollabThreadDetail) => void; refresh: RefreshCollab }) {
  const [content, setContent] = useState('');
  const save = useMutation({ mutationFn: (value: string) => createThreadRuling(code, { kind: 'note', content: value }),
    onSuccess: async detail => { await refresh(detail); onSaved(detail); onClose(); }, gcTime: 0 });

  return <WorkspaceDialog id="agent-collab-note" title={t('留异步便签')}
    description={t('便签会写入线程信箱，供参与分身下一轮读取。')} onClose={onClose} dismissDisabled={save.isPending}>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (content.trim()) save.mutate(content.trim()); }}>
      <label className="block text-sm font-semibold">{t('便签内容')}
        <textarea className={collabFieldClass} rows={4} value={content} required maxLength={4000} disabled={save.isPending} onChange={event => setContent(event.target.value)} />
      </label>
      <SkillError error={save.error} />
      <button type="submit" className="ui-button ui-button-primary" disabled={save.isPending || !content.trim()}>{t('写入线程信箱')}</button>
    </form>
  </WorkspaceDialog>;
}
