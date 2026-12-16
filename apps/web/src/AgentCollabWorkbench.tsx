import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type {
  A2ACollabScope, A2AThreadStatus, AgentInboundPolicy, CollabCitation, CollabDelegationMeta,
  CollabMessageItem, CollabThreadDetail, CollabThreadSummary, RegisteredAgentSummary, ResolveDelegationGateInput,
} from '../../../packages/contracts/src/agent-network';
import { isPublicCode } from '../../../packages/contracts/src/public-code';
import { ownPortrait } from './agentPortrait';
import { CollabDirectoryAction } from './CollabAgentDirectory';
import {
  agentCollabKey, agentFleetKey, createThreadRuling, getCollabThread, listCollabThreads,
  listRegisteredAgents, pendingThreadQuery, resolveDelegationGate, updateRegisteredAgent,
} from './agentNetworkApi';
import { AgentCollabContext, collabFieldClass, collabQuietButton, type RefreshCollab } from './AgentCollabContext';
import { AgentSessions } from './AgentSessions';
import {
  agentHarnessLabels, agentInboundPolicyLabels, agentPolicySources, agentProfileLabels, AgentInboundPolicyOptions, type AgentPolicySource,
} from './AgentRegistrationFields';
import type { AuthUser, ProjectSummary } from './api';
import { formatDate, formatDateTime, t } from './i18n';
import { CopyCommand, SkillError } from './SkillShared';
import { useLocale } from './useLocale';
import { WorkspaceDialog } from './WorkspaceDialog';
import { navigateWorkspace } from './workspaceNavigation';
import { agentCollabWorkspacePath, agentFleetWorkspacePath, agentSessionWorkspacePath, taskWorkspacePath, type WorkspaceRoute } from './workspaceRouting';
import './agentCollab.css';

const scopes = [
  { value: 'all', label: '全部记录' },
  { value: 'pending', label: '待我处理' },
  { value: 'public', label: '项目公开' },
  { value: 'private', label: '内部对话' },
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
  if (props.route.agentSessions) return <AgentSessions key={JSON.stringify([props.user.code, props.route.projectCode])} {...props} />;
  return <AgentCollab key={props.user.code} {...props} />;
}

function AgentCollab({ user, project, route }: AgentCollabProps) {
  useLocale();
  const queryClient = useQueryClient();
  const [boundaryVisible, setBoundaryVisible] = useState(true);
  const [contextOpen, setContextOpen] = useState(true);
  const [resolved, setResolved] = useState<{ list: string; code: string }>();
  const main = useRef<HTMLElement>(null);
  const backLink = useRef<HTMLAnchorElement>(null);
  const scope = route.agentCollabScope ?? (route.taskCode ? 'public' : 'all');
  const q = route.agentCollabSearch;
  const projectCode = project?.code ?? route.projectCode;
  const listProject = scope === 'private' ? undefined : projectCode;
  const privateDirectory = scope === 'private' || (!projectCode && scope !== 'public');
  const canBrowse = Boolean(user.code) && (privateDirectory || (project?.status === 'active'
    && project.code === route.projectCode && isPublicCode(project.code)));
  const taskCode = scope === 'private' ? undefined : route.taskCode;
  const listKey = [...agentCollabKey(user.code), 'list', scope, listProject, taskCode, q];
  const list = useQuery({
    queryKey: listKey,
    queryFn: ({ signal }) => listCollabThreads({ scope, project: listProject, task: taskCode, q }, signal),
    enabled: scope !== 'public' || !!projectCode,
    gcTime: 0,
    refetchInterval: 30_000,
  });
  const threads = list.isSuccess ? list.data.filter(thread => matchesContext(thread, scope, user.code, projectCode, taskCode)) : [];
  const firstThread = threads[0]?.thread_code;
  // The server filters pending work by the current owner. An old detail cache cannot establish membership.
  const selectedCode = threads.find(item => item.thread_code === route.agentThreadCode)?.thread_code;
  const listPath = agentCollabWorkspacePath(route, { scope, taskCode, q });
  const detailKey = [...agentCollabKey(user.code), 'detail', projectCode, route.agentThreadCode];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => getCollabThread(selectedCode ?? '', signal),
    enabled: !!selectedCode && (scope !== 'public' || !!projectCode),
    gcTime: 0,
    refetchInterval: 30_000,
  });
  const thread = selectedCode && detail.data?.thread_code === selectedCode && !detail.isError && matchesContext(detail.data, scope, user.code, projectCode, taskCode)
    && (scope !== 'pending' || needsDecision(detail.data, user.code)) ? detail.data : undefined;
  const firstThreadPath = firstThread && agentCollabWorkspacePath(route, { scope, taskCode, q, threadCode: firstThread });

  useEffect(() => {
    if (!list.isSuccess || selectedCode) return;
    const wide = window.matchMedia('(min-width: 64rem)');
    const select = () => {
      if (wide.matches && firstThreadPath) navigateWorkspace(firstThreadPath, { replace: true });
      else if (route.agentThreadCode) navigateWorkspace(listPath, { replace: true });
    };
    select();
    wide.addEventListener('change', select);
    return () => wide.removeEventListener('change', select);
  }, [firstThreadPath, list.isSuccess, listPath, route.agentThreadCode, selectedCode]);

  useEffect(() => {
    if (main.current && !window.matchMedia('(min-width: 64rem)').matches) {
      main.current.scrollTop = 0;
      backLink.current?.focus({ preventScroll: true });
    }
  }, [selectedCode]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const searchTerm = String(new FormData(event.currentTarget).get('q') ?? '').trim();
    navigateWorkspace(agentCollabWorkspacePath(route, { scope, taskCode, q: searchTerm || undefined }));
  }

  const refresh: RefreshCollab = updated => {
    if (updated && queryClient.getQueryCache().find({ queryKey: detailKey, exact: true })?.getObserversCount()) {
      const key = updated.thread_code === selectedCode ? detailKey : [...agentCollabKey(user.code), 'excerpt', updated.thread_code];
      queryClient.setQueryData(key, updated);
      if (scope === 'pending' && selectedCode === updated.thread_code && !needsDecision(updated, user.code)) {
        setResolved({ list: listPath, code: updated.thread_code });
        queryClient.setQueryData<CollabThreadSummary[]>(listKey, previous => previous?.filter(item => item.thread_code !== selectedCode));
      }
    }
    return queryClient.invalidateQueries({ queryKey: agentCollabKey(user.code) });
  };

  const filtered = Boolean(q || taskCode);
  const empty = (list.isSuccess && !threads.length) || (scope === 'public' && !projectCode);
  const firstContact = empty && !filtered && scope !== 'pending' && canBrowse;
  const directory = list.isSuccess && canBrowse && <CollabDirectoryAction key={JSON.stringify([user.code, scope, listProject])}
    userCode={user.code} context={privateDirectory ? {} : route} />;
  // The app shell polls this owner-scoped count only after project access is established.
  const pending = useQuery({ ...pendingThreadQuery(user.code, projectCode), enabled: false });
  const pendingCount = !filtered && canBrowse && (!projectCode || scope !== 'private') && pending.isSuccess
    ? pending.data.thread_count : 0;
  const sessionCount = !taskCode && canBrowse && projectCode && scope !== 'private' && pending.isSuccess
    ? pending.data.session_count ?? 0 : 0;
  const currentSpace = scope === 'private' ? t('个人空间') : project?.name ?? (projectCode || t('个人空间'));

  return <main ref={main} className="collab-workbench" data-selected={!!selectedCode}>
    <div className="collab-page">
      {selectedCode && <a ref={backLink} href={listPath} className="collab-back lg:hidden">← {t('返回会话列表')}</a>}
      <header className="collab-head">
        <div className="collab-heading">
          <h1>{t('协作记录')}</h1>
          <span title={currentSpace}>{currentSpace}</span>
          <a className="inline-flex items-center gap-1 rounded-lg bg-blue-50 px-2.5 py-1.5 text-sm font-semibold text-blue-800 hover:bg-blue-100"
            href={agentSessionWorkspacePath(route, { taskCode, filter: sessionCount > 0 ? 'pending' : undefined })}>
            <CollabIcon name="detail" />{t('工作会话')}
            {sessionCount > 0 && <span className="rounded-full bg-amber-100 px-1.5 text-xs text-amber-900">
              {t('待处理 {count} 场', { count: sessionCount })}</span>} ↗
          </a>
        </div>
        <div className="collab-header-actions">
          <form key={q ?? ''} role="search" onSubmit={search} className="collab-search">
            <button type="submit" aria-label={t('搜索')} title={t('搜索')}><CollabIcon name="search" /></button>
            <input name="q" type="search" defaultValue={q} maxLength={200}
              placeholder={t('搜索会话标题或内容')} aria-label={t('搜索协作会话')} />
            {q && <a href={agentCollabWorkspacePath(route, { scope, taskCode })} aria-label={t('清除搜索')} title={t('清除搜索')}>×</a>}
          </form>
          {!firstContact && directory}
        </div>
        {boundaryVisible && <div className="collab-hint">
          <p>{t('在这里查看、审批或裁决。查看会话不会领取消息，收发请使用已连接的 Agent。')}</p>
          <button type="button" onClick={() => setBoundaryVisible(false)} aria-label={t('关闭协作提示')}>×</button>
        </div>}
      </header>
      <nav className="collab-tabs" aria-label={t('协作范围筛选')}>
        {scopes.map(option => {
          const label = t(option.label);
          if (option.value === 'public' && !projectCode) return <span key={option.value}
            aria-disabled="true" title={t('请先选择项目')}><CollabIcon name="public" />{label}</span>;
          return <a key={option.value} href={agentCollabWorkspacePath(route, { scope: option.value, taskCode: option.value === 'private' ? undefined : taskCode, q })}
            aria-current={scope === option.value ? 'page' : undefined}>
            <CollabIcon name={option.value} />{label}
            {option.value === 'pending' && pendingCount > 0 && <b>{pendingCount}</b>}
          </a>;
        })}
      </nav>
      {taskCode && <div className="collab-task">
        <span>{t('任务筛选')} <code>{taskCode}</code></span>
        <a href={agentCollabWorkspacePath(route, { scope, q })}>{t('清除')} ×</a>
      </div>}
      {resolved?.list === listPath && !threads.some(item => item.thread_code === resolved.code) &&
        <p role="status" className="collab-receipt">{t('已处理。')}
          <a href={agentCollabWorkspacePath(route, { scope: 'all', threadCode: resolved.code })}>
            {t('查看处理记录')} ↗
          </a>
        </p>}
      <div className="collab-board flex flex-col lg:flex-row">
        {list.isLoading && <p role="status" className="collab-placeholder">{t('正在读取协作会话…')}</p>}
        {list.isError && <div className="collab-placeholder"><SkillError error={list.error} /><button type="button" className={collabQuietButton} onClick={() => void list.refetch()}>{t('重试')}</button></div>}
        {threads.length > 0 && <aside aria-label={t('协作会话')} className="collab-list">
          <div className="collab-list-heading">
            <h2>{t('协作会话')} <span>{threads.length}</span></h2>
            <button type="button" title={t('刷新会话')} aria-label={t('刷新会话')} disabled={list.isFetching}
              onClick={() => void list.refetch()}><CollabIcon name="refresh" /></button>
          </div>
          <ul>
            {threads.map(item => <li key={item.thread_code}>
              <ThreadListItem thread={item} selected={item.thread_code === selectedCode}
                href={agentCollabWorkspacePath(route, { scope, taskCode, q, threadCode: item.thread_code })} />
            </li>)}
          </ul>
        </aside>}
        {thread ? <Timeline key={JSON.stringify([projectCode, thread.thread_code])} thread={thread} user={user} project={project} refresh={refresh}
          contextOpen={contextOpen} toggleContext={() => setContextOpen(open => !open)} />
          : selectedCode ? <section className="collab-placeholder">
            {detail.isError ? <><SkillError error={detail.error} /><button type="button" className={collabQuietButton} onClick={() => void detail.refetch()}>{t('重试')}</button></>
              : <p role="status">{t(detail.data ? '此会话不在当前协作范围内。' : '正在读取时间线…')}</p>}
          </section> : empty && <EmptyThreads route={route} scope={scope} projectCode={listProject} filtered={filtered}
            directory={firstContact && directory} />}
      </div>
    </div>
  </main>;
}

const iconPaths = {
  all: 'M4 4h16v12H9l-5 4V4Zm4 5h8m-8 3h5',
  pending: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM12 7.5V12l3 2',
  public: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
  private: 'M7 10V8a5 5 0 1 1 10 0v2M6 10h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1ZM12 14v2',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15 15l5 5',
  refresh: 'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6',
  down: 'M12 4v14m-6-6 6 6 6-6',
  detail: 'M4 5h16v14H4zM14 5v14',
  note: 'M6 4h13v10l-5 5H5V4h1ZM14 19v-5h5M9 8h6m-6 3h3',
  check: 'M5 12l5 5 9-10',
};

function CollabIcon({ name }: { name: keyof typeof iconPaths }) {
  return <svg className="collab-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d={iconPaths[name]} /></svg>;
}

function EmptyThreads({ route, scope, filtered, projectCode, directory }: {
  route: WorkspaceRoute; scope: A2ACollabScope; filtered: boolean; projectCode?: string; directory: React.ReactNode;
}) {
  const pending = scope === 'pending';
  const needsProject = scope === 'public' && !projectCode;
  const title = needsProject ? '请先选择项目' : filtered ? '没有匹配的协作会话。' : pending ? '没有需要你处理的协作' : '开始第一次协作';
  const reset = needsProject || filtered || pending;
  const hint = needsProject ? '选择项目后，就能查看成员之间的公开协作。'
    : filtered ? '换个关键词，或清除筛选以查看当前范围的会话。'
      : pending ? '新的委派审批和裁决请求会出现在这里。'
        : projectCode ? '查找项目中已共享的 Agent，在客户端确认身份后发起咨询。'
          : '让自己的两个 Agent 在客户端发起一次私下咨询，对话仅你可见。';
  return <section className="collab-empty">
    <div className="collab-pair" aria-hidden="true">
      <svg viewBox="0 0 420 228" fill="none">
        <ellipse cx="211" cy="146" rx="191" ry="62" stroke="#c0d3fa" strokeDasharray="3 5" transform="rotate(-9 211 146)" />
        <path d="M24 111q9 0 9-10 0 10 9 10-9 0-9 10 0-10-9-10ZM347 51q10 0 10-12 0 12 10 12-10 0-10 12 0-12-10-12Z" fill="#93b0fa" />
        <circle cx="75" cy="48" r="4" fill="#ffc5a2" /><circle cx="388" cy="150" r="3" fill="#91b1ff" />
      </svg>
      <img className="collab-blue" alt="" src="/agent/companion-0.webp" width="172" height="172" draggable={false} />
      <img className="collab-orange" alt="" src="/agent/companion-1.webp" width="154" height="154" draggable={false} />
      <div className="collab-bubble">
        {reset ? <CollabIcon name={needsProject ? 'public' : filtered ? 'search' : 'check'} /> : <i />}
      </div>
    </div>
    <h2 role="status">{t(title)}</h2>
    <p>{t(hint)}</p>
    <div className="collab-empty-actions">
      {reset ? <a className="collab-cta" href={agentCollabWorkspacePath(route, { scope: filtered && !needsProject ? scope : 'all' })}>
        {t(filtered && !needsProject ? '清除筛选' : '查看全部记录')}
      </a> : <>
        {directory}
        <a className="collab-fleet-link" href={agentFleetWorkspacePath(projectCode ? route : {})}>{t('我的 Agent')} <span aria-hidden="true">↗</span></a>
      </>}
    </div>
  </section>;
}

function matchesContext(thread: CollabThreadSummary, scope: A2ACollabScope, userCode: string, projectCode?: string, taskCode?: string) {
  if (scope === 'private' && thread.visibility !== 'private') return false;
  if (scope === 'public' && thread.visibility !== 'public') return false;
  if (thread.visibility === 'private' && thread.owner_user_code !== userCode) return false;
  if (scope !== 'private' && projectCode && (thread.visibility !== 'public' || thread.project_code !== projectCode)) return false;
  return !taskCode || thread.task_code === taskCode;
}

function canDecline(delegation: CollabDelegationMeta) {
  return delegation.gate_status === 'pending' && (delegation.can_viewer_reject_gate ?? delegation.can_viewer_decide_gate);
}

function pendingRequest(thread: CollabThreadDetail, userCode: string) {
  return thread.messages.find(({ delegation }) => delegation?.target_owner_user_code === userCode && canDecline(delegation));
}

function needsDecision(thread: CollabThreadDetail, userCode: string) {
  return (thread.status === 'awaiting_ruling' && thread.owner_user_code === userCode && thread.can_viewer_ruling)
    || !!pendingRequest(thread, userCode);
}

function ThreadListItem({ thread, selected, href }: { thread: CollabThreadSummary; selected: boolean; href: string }) {
  return <a href={href} aria-current={selected ? 'true' : undefined} className="collab-list-item">
    <div>
      <span className="collab-status" data-state={thread.status}>{t(threadStatus[thread.status])}</span>
      <time dateTime={thread.updated_at} title={formatDateTime(thread.updated_at)}>
        {formatDateTime(thread.updated_at, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
      </time>
    </div>
    <h3 className="line-clamp-2">{thread.title}</h3>
    {thread.last_message_preview && <p className="line-clamp-2">{thread.last_message_preview}</p>}
    <div>
      <VisibilityBadge visibility={thread.visibility} />
      {thread.pending_gate_count > 0 ? <b>{t('{count} 项待审批', { count: thread.pending_gate_count })}</b>
        : thread.message_count > 0 && <span>{t('{count} 条消息', { count: thread.message_count })}</span>}
    </div>
  </a>;
}

function VisibilityBadge({ visibility }: { visibility: CollabThreadSummary['visibility'] }) {
  return <span className="collab-visibility">
    <CollabIcon name={visibility} />{t(visibility === 'private' ? '仅本人可见' : '项目公开')}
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
  const pendingGate = pendingRequest(thread, user.code);
  const pendingRuling = thread.status === 'awaiting_ruling' && thread.can_viewer_ruling;
  const rulingMessage = pendingRuling ? [...thread.messages].reverse().find(message => message.kind === 'agent_message')?.message_code : rulingReceipt;
  const pendingId = useId();
  const rulingId = `${pendingId}-ruling`;
  const refreshPolicy = () => Promise.all([refresh(), queryClient.invalidateQueries({ queryKey: agentFleetKey(user.code) })]);
  const senders = new Map(thread.topology.nodes.map(node => [node.agent_code, node]));
  const latest = thread.messages.at(-1);
  const dates = thread.messages.map(message => formatDate(message.created_at, { year: 'numeric', month: 'long', day: 'numeric' }));
  const fleet = useQuery({
    queryKey: [...agentFleetKey(user.code), 'gate-policy'],
    queryFn: ({ signal }) => listRegisteredAgents(undefined, signal),
    enabled: thread.messages.some(({ delegation }) => delegation?.target_owner_user_code === user.code && delegation.can_viewer_decide_gate),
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
    <section aria-label={t('协作时间线')} className="collab-timeline">
      <header className="collab-thread-header">
        <div className="collab-thread-top">
          <VisibilityBadge visibility={thread.visibility} />
          <span className="collab-status" data-state={thread.status}>{t(threadStatus[thread.status])}</span>
          <div className="collab-thread-actions">
            {thread.can_viewer_ruling && <button type="button" onClick={() => setNoteOpen(true)} aria-label={t('留异步便签')} title={t('留异步便签')}>
              <CollabIcon name="note" /><span>{t('留异步便签')}</span>
            </button>}
            <button type="button" aria-label={t('A2A 协议元数据')} title={t('A2A 协议元数据')} aria-pressed={protocol}
              onClick={() => setProtocol(open => !open)}>A2A</button>
            <button type="button" className="collab-desktop" aria-expanded={contextOpen} aria-controls="collab-context" aria-label={t(contextOpen ? '收起关联信息' : '展开关联信息')}
              title={t(contextOpen ? '收起关联信息' : '展开关联信息')} onClick={toggleContext}><CollabIcon name="detail" /></button>
            <button type="button" className="collab-mobile" aria-label={t('查看关联信息')} onClick={() => {
              if (!contextOpen) toggleContext();
              requestAnimationFrame(() => jumpTo('collab-context'));
            }}><CollabIcon name="detail" /></button>
          </div>
        </div>
        <h2>{thread.title}</h2>
        <div className="collab-thread-meta">
          <span>{t('{count} 条消息', { count: thread.messages.length })}</span>
          {!!senders.size && <span>{t('{count} 个 Agent 参与', { count: senders.size })}</span>}
          {latest && <button type="button" onClick={() => jumpTo(messageId(latest.message_code))}>{t('最新消息')}<CollabIcon name="down" /></button>}
        </div>
        <div className="collab-thread-refs">
          {thread.visibility === 'public' && isPublicCode(thread.project_code) && isPublicCode(thread.collaboration_code) &&
            <a className="font-semibold text-cyan-800 hover:underline" href={agentSessionWorkspacePath({ projectCode: thread.project_code }, {
              sessionCode: thread.collaboration_code, panel: 'messages',
            })}>← {t('回到工作会话')}</a>}
          {linkedTask && <span>{t('关联任务')} {thread.project_code ? <a className="font-semibold text-cyan-800 hover:underline" href={taskWorkspacePath(thread.project_code, linkedTask)}>{linkedTask}</a> : <code>{linkedTask}</code>}</span>}
          {protocol && <span>A2A Context <code className="text-slate-800">{thread.a2a_context_id}</code></span>}
          {thread.base_snapshot !== null && <span>{t('基线快照 #{revision}', { revision: thread.base_snapshot })}</span>}
          {highlightLabel && <button type="button" onClick={() => setHighlight(undefined)} className="font-semibold text-cyan-800 hover:underline">{t('清除 {agent} 高亮', { agent: highlightLabel })}</button>}
        </div>
        {noteReceipt && <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-emerald-800">
          {t('异步便签已写入线程信箱。')}
          <button type="button" className={collabQuietButton} onClick={() => jumpTo(messageId(noteReceipt))}>{t('定位到便签 ↓')}</button>
        </div>}
      </header>
      <div className="collab-stream">
        {(pendingGate || pendingRuling) && <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-950 sm:px-5">
          <span className="font-semibold">{pendingGate ? t('有委派请求等待你的决定。') : t('Agent 方案出现分歧，等待人工裁决。')}</span>
          <div className="flex flex-wrap gap-2">
            {pendingGate && <button type="button" className={collabQuietButton} onClick={() => jumpTo(messageId(pendingGate.message_code))}>{t('定位到请求卡 ↓')}</button>}
            {pendingRuling && <button type="button" className={collabQuietButton} onClick={() => jumpTo(rulingId)}>{t('定位到裁决卡 ↓')}</button>}
          </div>
        </div>}
        <div className="collab-stream-items">
          {thread.visibility === 'private' && <p className="collab-privacy">{t('这段对话仅本人可见。只有你确认发布的结论摘录会进入项目。')}</p>}
          {thread.same_principal_self_check && <p className="collab-privacy">{t('同主体多 Agent 自检记录 · 不替代正式跨成员独立验收')}</p>}
          {thread.messages.map((message, index) => <Fragment key={message.message_code}>
            {dates[index] !== dates[index - 1] && <div className="collab-day">{dates[index]}</div>}
            <TimelineMessage message={message} userCode={user.code} sender={message.sender_agent_code ? senders.get(message.sender_agent_code) : undefined}
              highlighted={!!highlight && highlight === message.sender_agent_code} protocol={protocol} onCitation={setCitation}>
              {message.delegation && <GateCard messageCode={message.message_code} delegation={message.delegation} refresh={refresh} refreshPolicy={refreshPolicy}
                projectCode={thread.visibility === 'public' ? thread.project_code ?? undefined : undefined}
                editable={message.delegation.target_owner_user_code === user.code} requester={message.sender_user_code === user.code}
                senderOwner={message.sender_user_code ?? (message.sender_agent_code && senders.get(message.sender_agent_code)?.owner_user_code)}
                target={fleet.data?.find(agent => agent.agent_code === message.delegation?.target_agent_code)} />}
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

function TimelineMessage({ message, userCode, sender, highlighted, protocol, onCitation, children }: {
  userCode: string; message: CollabMessageItem; sender?: CollabThreadDetail['topology']['nodes'][number]; highlighted: boolean; protocol: boolean; onCitation: (citation: CollabCitation) => void; children?: React.ReactNode;
}) {
  const human = message.kind === 'human_ruling' || message.kind === 'human_note';
  const system = message.kind === 'system_event';
  const content = system && message.sender_user_code === null && platformMessages.includes(message.content) ? t(message.content) : message.content;
  const artifactTitle = system && message.artifact_title && message.protocol_meta?.startsWith('adopt.') && adoptionArtifactTitles.includes(message.artifact_title)
    ? t(message.artifact_title) : message.artifact_title;
  const avatar = !system && !human && sender ? ownPortrait(sender, userCode) : undefined;
  const name = sender?.display_name || message.sender_display_name || t(system ? '平台事件' : '会话成员');
  return <article id={messageId(message.message_code)} tabIndex={-1} aria-live={human ? 'polite' : undefined}
    className="collab-message" data-kind={message.kind} data-highlighted={highlighted}>
    <div className="collab-message-body">
      <div className="collab-author">
        <span className="collab-avatar" aria-hidden="true">
          {system ? <CollabIcon name="all" /> : avatar ? <img alt="" width="36" height="36" src={avatar} /> : Array.from(name.trim())[0]}
        </span>
        <div className="collab-byline">
          <strong>{name}</strong>
          {sender && sender.owner_display_name !== name && <span>{sender.owner_display_name}</span>}
          {message.sender_agent_handle && <span title={message.sender_display_name} className="collab-handle">
            {message.sender_agent_handle}{message.sender_harness_kind && ` · ${t(agentHarnessLabels[message.sender_harness_kind])}`}
          </span>}
          {message.sender_profile && <span className="collab-profile">{t(agentProfileLabels[message.sender_profile])}</span>}
          {human && <span className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-950">{t(message.kind === 'human_ruling' ? '人工裁决' : '异步便签')}</span>}
        </div>
        <div className="collab-time">
          <time dateTime={message.created_at} title={formatDateTime(message.created_at)}>{formatDateTime(message.created_at, { hour: '2-digit', minute: '2-digit' })}</time>
          {message.base_snapshot !== null && <span>{t('基线快照 #{revision}', { revision: message.base_snapshot })}</span>}
        </div>
      </div>
      <p className="collab-text">{content}</p>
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

function GateCard({ projectCode, messageCode, delegation, editable, requester, senderOwner, target, refresh, refreshPolicy }: {
  projectCode?: string; messageCode: string; delegation: CollabDelegationMeta; editable: boolean; requester: boolean;
  senderOwner?: string | null; target?: RegisteredAgentSummary;
  refresh: RefreshCollab; refreshPolicy: () => Promise<unknown>;
}) {
  const id = useId();
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [policyOpen, setPolicyOpen] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);
  const source = !senderOwner ? undefined : senderOwner === delegation.target_owner_user_code
    ? 'same_account_inbound_policy' : 'other_account_inbound_policy';
  const policy = source && target ? target[source] ?? target.inbound_policy : undefined;
  const decision = useMutation({
    mutationFn: (input: ResolveDelegationGateInput) => resolveDelegationGate(messageCode, input),
    onSuccess: refresh,
    gcTime: 0,
  });
  const changePolicy = useMutation({
    mutationFn: ({ field, value }: { field: AgentPolicySource; value: AgentInboundPolicy }) =>
      updateRegisteredAgent(delegation.target_agent_code, { [field]: value }),
    onSuccess: async () => { setPolicyOpen(false); setPolicySaved(true); await refreshPolicy(); },
    gcTime: 0,
  });
  const status = delegation.gate_status;
  const recipient = editable && (status === 'approved' || status === 'not_required');
  const allowApproval = delegation.can_viewer_decide_gate;
  const allowDenial = editable && canDecline(delegation);
  const receipt = status === 'approved' || status === 'rejected';
  const rejectedByPlatform = !!delegation.gate_decided_at;
  const tone = status === 'pending' ? 'border-amber-200 bg-amber-50 text-amber-950'
    : status === 'approved' ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
      : status === 'rejected' ? 'border-rose-200 bg-rose-50 text-rose-950' : 'border-slate-200 bg-slate-50 text-slate-800';

  return <section className={`collab-gate space-y-2 rounded-xl border px-3.5 py-3 text-xs sm:px-4 ${tone}`}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="break-words font-bold">{t(delegationKind[delegation.task_kind])} <span aria-hidden="true">→</span> {delegation.target_agent_handle}</span>
      {status === 'pending' && <span>{t('等待审批，委派尚未投递。')}</span>}
      {status === 'pending' && allowApproval && source && policy &&
        <span>{t('当前规则')} · {t(agentPolicySources[source])} · {t(agentInboundPolicyLabels[policy])}</span>}
    </div>
    {status === 'pending' && !editable && <p>{t('仅接收方可以审批。')}</p>}
    {status === 'pending' && editable && !allowDenial && <p>{t('当前分身无法审批，请检查分身状态和项目权限。')}</p>}
    {allowDenial && <>
      {!allowApproval && <p className="leading-5">{t('分身停用或权限不足，无法放行。你仍可拒绝。')}</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        {allowApproval && <button type="button" aria-label={t('批准放行')} disabled={decision.isPending || changePolicy.isPending} className="ui-button ui-button-success"
          onClick={() => decision.mutate({ decision: 'approve', note: note.trim() || undefined })}>{t('批准放行')}</button>}
        <button type="button" aria-label={t('拒绝')} disabled={decision.isPending || changePolicy.isPending} className="ui-button ui-button-danger"
          onClick={() => decision.mutate({ decision: 'reject', note: note.trim() || undefined })}>{t('拒绝')}</button>
        <button type="button" aria-expanded={noteOpen} aria-controls={`${id}-note`} className={collabQuietButton} onClick={() => setNoteOpen(open => !open)}>
          {t(noteOpen ? '收起说明' : allowApproval ? '+ 附一句约束说明' : '+ 填写拒绝理由')}
        </button>
        {allowApproval && source && <div className="relative ml-auto" onKeyDown={event => { if (event.key === 'Escape') setPolicyOpen(false); }}>
          <button type="button" aria-expanded={policyOpen} aria-controls={`${id}-policy`} className={collabQuietButton}
            disabled={decision.isPending || changePolicy.isPending} onClick={() => setPolicyOpen(open => !open)}>{t('调整默认规则')} ▾</button>
          {policyOpen && <form id={`${id}-policy`} onSubmit={event => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get('policy') as AgentInboundPolicy;
            changePolicy.mutate({ field: source, value });
          }} className="absolute right-0 top-full z-20 mt-1 w-64 max-w-[calc(100vw-3rem)] space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-slate-900 shadow-lg">
            <label className="block font-semibold">{t(agentPolicySources[source])}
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
      {noteOpen && <label id={`${id}-note`} className="block font-semibold">{t(allowApproval ? '放行约束或拒绝理由（可选）' : '拒绝理由（可选）')}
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
    {(requester || recipient) && <details className="text-slate-700">
      <summary className="cursor-pointer py-1 font-semibold text-cyan-800">{t('在原 Agent 中接续')}</summary>
      <p className="mb-2 leading-5">{t('请在原分身中查询历史。查看会话不会领取未读消息。若无权限，请核对分身绑定和项目授权。')}</p>
      <CopyCommand command={'poll_agent_inbox ' + JSON.stringify({ projectCode, a2a_task_code: delegation.a2a_task_code })} />
      {recipient && projectCode && <>
        <p className="mb-2 leading-5">{t('断线后可找回这个项目中尚未完成的收件任务。')}</p>
        <CopyCommand command={'poll_agent_inbox ' + JSON.stringify({ projectCode, recover_open: true })} />
      </>}
    </details>}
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
