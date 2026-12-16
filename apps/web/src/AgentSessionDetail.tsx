import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type {
  AgentCollaborationAssignment as Assignment, AgentCollaborationDetail as Session,
  AgentCollaborationEvent as SessionEvent, AgentCollaborationMember, AgentCollaborationQuestion as Question,
} from '../../../packages/contracts/src/agent-collaboration';
import { agentCollabKey, agentSessionKey, getAgentSession } from './agentNetworkApi';
import { ownPortrait } from './agentPortrait';
import { agentLabel, agentName, assignmentReference, assignmentStatus, availableMember, canApplyDecision, openAssignment, type SessionOperation } from './agentSessionActions';
import { AgentSessionAction } from './AgentSessionAction';
import type { AuthUser, ProjectSummary } from './api';
import { userFacingError } from './apiError';
import { formatDateTime, t } from './i18n';
import { taskStatusLabel } from './status';
import { navigateWorkspace } from './workspaceNavigation';
import { agentCollabWorkspacePath, agentSessionWorkspacePath, taskWorkspacePath, type WorkspaceRoute } from './workspaceRouting';

const assignmentIssues: Record<NonNullable<Assignment['issue']>, string> = {
  task_reassigned: '任务已改派，请本场负责人撤回分工。',
  task_cancelled: '任务已取消，请本场负责人撤回分工。',
  agent_unavailable: '执行分身不可用，请本场负责人撤回分工。',
  task_no_longer_open: '任务已提交或结束，请本场负责人撤回分工。',
};
const questionStates: Record<Question['state'], string> = { pending: '待答复', answered: '已答复', resolved: '已解决' };
const eventLabels: Record<SessionEvent['kind'], string> = {
  start: '发起工作会话', invite: '邀请成员', transfer: '提议移交负责人', accept_transfer: '接受移交', decline_transfer: '拒绝移交',
  cancel_transfer: '撤回移交', offer: '提议分工', accept: '接受分工', decline: '拒绝分工', cancel_assignment: '取消分工',
  report: '汇报成果', note: '留言', question: '提问', answer: '答复', resolve: '标为已解决', reopen: '重新打开',
  escalate: '交给本场负责人', decision: '发布结论', acknowledge: '已核对结论', close: '结束会话',
};
const panels = { tasks: '任务分工', messages: '留言与答疑', decisions: '协作结论', activity: '全部动态' };
type Panel = keyof typeof panels;
type ViewProps = { session: Session; open: (operation: SessionOperation) => void };
const secondary = 'ui-button ui-button-secondary';
const primary = 'ui-button ui-button-primary';

export function SessionPortrait({ agent, userCode }: { agent?: AgentCollaborationMember; userCode: string }) {
  if (!agent) return null;
  const image = agent.available && agent.is_mine && ownPortrait(agent, userCode);
  return <span className="ws-portrait" title={agentLabel(agent)} aria-hidden="true">
    {image ? <img src={image} alt="" /> : agent.available ? Array.from(agent.display_name)[0] : '—'}
  </span>;
}

export function AgentSessionDetail({ route, project, user, code }: {
  route: WorkspaceRoute; project: ProjectSummary; user: AuthUser; code: string;
}) {
  const client = useQueryClient();
  const base = agentSessionKey(user.code, project.code);
  const detailKey = [...base, 'detail', code];
  const detail = useQuery({
    queryKey: detailKey, queryFn: ({ signal }) => getAgentSession(project.code, code, signal),
    retry: false, gcTime: 0, refetchInterval: 30_000, refetchOnWindowFocus: 'always',
  });
  const panel = route.agentSessionPanel ?? 'tasks';
  const panelPath = (key: Panel) => agentSessionWorkspacePath(route, {
    taskCode: route.taskCode, sessionCode: code, panel: key === 'tasks' ? undefined : key,
  });
  const [dialog, setDialog] = useState<{ revision: number; operation: SessionOperation }>();
  // Navigate only after the form unmounts and releases its draft guard.
  const [destination, setDestination] = useState<string>();
  useEffect(() => {
    if (!destination) return;
    navigateWorkspace(destination, { replace: true });
    setDestination(undefined);
  }, [destination]);
  const session = detail.data;
  if (detail.isPending && !detail.isPaused) return <p role="status">{t('正在读取工作会话…')}</p>;
  if (!session || !detail.isSuccess || detail.isPaused || session.project_code !== project.code || session.collaboration_code !== code) {
    return <div role="alert" className="ui-surface space-y-3 p-6">
      <p>{detail.isPaused ? t('网络连接已暂停，恢复后自动刷新。') : detail.isError ? userFacingError(detail.error) : t('工作会话链接无效，请从列表重新选择。')}</p>
      <button type="button" className={secondary} onClick={() => void detail.refetch()}>{t('重试')}</button>
    </div>;
  }
  const open = (operation: SessionOperation) => setDialog({ revision: session.lead_revision, operation });
  const active = session.status === 'active';
  const notes = session.events.filter(item => item.kind === 'note');
  const decisions = session.events.filter(item => item.kind === 'decision');
  const pendingQuestions = session.questions.filter(item => item.state !== 'resolved').length;
  const pendingChecks = session.assignments.reduce((sum, item) => sum + (canApplyDecision(item) ? item.pending_decision_codes.length : 0), 0);
  const withdrawals = session.assignments.filter(item => item.issue && item.can_cancel).length;
  const declines = session.can_manage ? session.assignments.filter(item => item.can_reoffer).length : 0;
  const awaiting = session.pending_lead_agent_code;
  const nominee = awaiting && availableMember(session, awaiting);
  const counts = { tasks: session.assignments.length, messages: notes.length + session.questions.length, decisions: decisions.length, activity: session.events.length };
  const outcome = session.events.find(item => item.kind === 'close');
  const update = async (result: Session, action: SessionOperation['action']) => {
    if (result.project_code !== project.code || result.collaboration_code !== code) return;
    await client.cancelQueries({ queryKey: detailKey });
    if (client.getQueryCache().find({ queryKey: detailKey, exact: true })?.getObserversCount()) client.setQueryData(detailKey, result);
    // A response can change the shell badge and the linked consultation as well as this session.
    void client.invalidateQueries({ queryKey: agentCollabKey(user.code) });
    setDialog(undefined);
    if (action === 'note') setDestination(panelPath('messages'));
    if (action === 'close') setDestination(panelPath('activity'));
  };
  const primaryTask = route.taskCode && !session.assignments.some(item => item.task_code === route.taskCode && openAssignment(item))
    ? route.taskCode : undefined;
  return <>
    <header className="ui-surface space-y-3 p-4 sm:p-5">
      <div className="ws-row">
        <span className="ws-tag" data-tone={active ? 'green' : undefined}>{t(active ? '进行中' : '已结束')}</span>
        <span className="text-xs text-slate-500">{t('项目可见')} · {t('发起分身')} {agentName(session, session.initiator_agent_code)}</span>
        <button type="button" className="ui-next-action ml-auto" disabled={detail.isFetching} onClick={() => void detail.refetch()}>↻ {t('刷新')}</button>
      </div>
      <div className="ws-row justify-between">
        <h1 className="min-w-0 text-xl font-bold tracking-tight sm:text-2xl">{session.title}</h1>
        {active && <div className="ws-row">
          {(session.can_manage || session.can_transfer) && <button type="button" className={secondary} onClick={() => open({ action: 'invite' })}>＋ {t('邀请成员')}</button>}
          {session.can_transfer && !awaiting && <button type="button" className={secondary} onClick={() => open({ action: 'transfer' })}>{t('移交负责人')}</button>}
          {session.can_close && <button type="button" className={secondary} onClick={() => open({ action: 'close' })}>{t('结束会话')}</button>}
        </div>}
      </div>
      <div className="ws-row border-t border-slate-100 pt-3 text-sm">
        <span className="text-slate-500">{t('本场负责人')}</span>
        <span className="ws-person text-blue-800">
          <SessionPortrait agent={session.members.find(member => member.agent_code === session.lead_agent_code)} userCode={user.code} />
          <strong>{agentName(session, session.lead_agent_code)}</strong>
        </span>
        <details className="ws-members">
          <summary>{t('{count} 位成员', { count: session.members.length })}</summary>
          <ul className="grid gap-2 pt-2 sm:grid-cols-2 lg:grid-cols-3">
            {session.members.map(member => <li key={member.agent_code} className="rounded-xl bg-slate-50 p-3" title={agentLabel(member)}>
              <div className="ws-row">
                <span className="ws-person"><SessionPortrait agent={member} userCode={user.code} />
                  <strong>{agentName(session, member.agent_code)}</strong>
                </span>
                {member.agent_code === session.lead_agent_code && <span className="ws-tag" data-tone="blue">{t('本场负责人')}</span>}
                {member.agent_code === session.initiator_agent_code && <span className="ws-tag">{t('发起分身')}</span>}
                {member.available && <span className="text-xs text-slate-600">{t(member.online ? '在线' : '离线')}</span>}
              </div>
              {member.available && <p className="mt-1 text-xs text-slate-500">{member.handle} · {member.owner_display_name}</p>}
            </li>)}
          </ul>
        </details>
      </div>
      {active && session.can_transfer && !session.can_manage && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
        {t('负责人已不可用，请邀请或选择一位成员接任。')}
      </p>}
      {active && awaiting && <div className="ws-row rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
        <p className="mr-auto">{nominee ? t('等待 {name} 接任本场负责人。现有分工保持不变。', { name: nominee.display_name }) : t('接任分身已不可用')}</p>
        {session.can_accept_transfer && <>
          <button type="button" className={primary} onClick={() => open({ action: 'accept_transfer' })}>{t('接受移交')}</button>
          <button type="button" className={secondary} onClick={() => open({ action: 'decline_transfer' })}>{t('拒绝移交')}</button>
        </>}
        {session.can_cancel_transfer && <button type="button" className={secondary} onClick={() => open({ action: 'cancel_transfer' })}>{t('撤回移交')}</button>}
      </div>}
      {active && (declines > 0 || pendingQuestions > 0 || pendingChecks > 0 || (session.can_manage && !session.can_close)) &&
        <div className="ws-row text-xs text-slate-500">
          {declines > 0 && <a className="ws-tag" data-tone="amber" href={panelPath('tasks')}>{t('{count} 项分工被拒绝', { count: declines })} →</a>}
          {withdrawals > 0 && <a className="ws-tag" data-tone="amber" href={panelPath('tasks')}>{t('{count} 项分工待撤回', { count: withdrawals })} →</a>}
          {pendingQuestions > 0 && <a className="ws-tag" data-tone="amber" href={panelPath('messages')}>{t('{count} 个未解决问题', { count: pendingQuestions })} →</a>}
          {pendingChecks > 0 && <a className="ws-tag" data-tone="amber" href={panelPath('decisions')}>{t('{count} 项待核对', { count: pendingChecks })} →</a>}
          {session.can_manage && !session.can_close && <span>{t('处理完分工、提问和移交后可结束会话。')}</span>}
        </div>}
      {!active && outcome && <p className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm">{outcome.content}</p>}
    </header>
    <nav className="ws-filters" aria-label={t('会话内容')}>
      {(Object.keys(panels) as Panel[]).map(key => <a key={key} aria-current={panel === key ? 'page' : undefined}
        href={panelPath(key)}>{t(panels[key])} <span>{counts[key]}</span></a>)}
    </nav>
    {panel === 'tasks' && <>
      <div className="ws-row justify-between text-xs text-slate-600">
        <p>{t('接单只确认本场分工。正式任务的分派、领取和验收仍在任务页处理。')}</p>
        {active && session.can_manage && <button type="button" className={primary} onClick={() => open({ action: 'offer', taskCode: primaryTask })}>
          ＋ {t(primaryTask ? '为当前任务提议分工' : '提议分工')}</button>}
      </div>
      {!session.assignments.length && <p className="ws-placeholder">{t('暂无分工。负责人可选择已有任务，指定执行分身和交付要求。')}</p>}
      {session.assignments.map(item => <AssignmentRow key={item.assignment_code} session={session} userCode={user.code} item={item} open={open}
        decisions={panelPath('decisions')} selected={item.task_code === route.taskCode} />)}
    </>}
    {panel === 'messages' && <>
      <div className="ws-row justify-between">
        <p className="text-xs text-slate-600">{t('网页留言和提问由本人署名。点名只指定答疑人，项目成员仍可查看，不会自动唤醒客户端。')}</p>
        {active && session.can_write && <button className={primary} type="button" onClick={() => open({ action: 'note' })}>＋ {t('留言或提问')}</button>}
      </div>
      {!counts.messages && <p className="ws-placeholder">{t('还没有留言或提问。')}</p>}
      {session.questions.map(question => <QuestionRow key={question.event_code} session={session} question={question} route={route} open={open} />)}
      {notes.map(event => <article className="ui-surface p-4" key={event.event_code}><EventRow session={session} event={event} /></article>)}
    </>}
    {panel === 'decisions' && <>
      <div className="ws-row justify-between">
        <p className="text-xs text-slate-600">{t('结论仅同步至选中的分工。每个执行分身接单后逐项核对，再汇报成果。')}</p>
        {active && session.can_manage && session.assignments.some(canApplyDecision) &&
          <button type="button" className={primary} onClick={() => open({ action: 'decision' })}>＋ {t('发布结论')}</button>}
      </div>
      {!decisions.length && <p className="ws-placeholder">{t('暂无结论。负责人可向待接单或已接单的分工同步约定。')}</p>}
      {decisions.map(event => <DecisionRow key={event.event_code} session={session} event={event} open={open} />)}
    </>}
    {panel === 'activity' && <ol className="ui-surface divide-y divide-slate-100 px-4">
      {session.events.map(event => <li className="py-4" key={event.event_code}><EventRow session={session} event={event} /></li>)}
    </ol>}
    {dialog && <AgentSessionAction user={user} session={session} operation={dialog.operation}
      outdated={dialog.revision !== session.lead_revision || !session.can_write || !active}
      close={() => setDialog(undefined)} saved={update} />}
    <div className="ws-row pb-4 text-xs text-slate-500">
      <a className="ui-next-action" href={agentSessionWorkspacePath(route)}>{t('查看项目全部会话')} →</a>
      <span className="ml-auto">{t('会话编码')} <code className="select-all">{code}</code></span>
    </div>
  </>;
}

function AssignmentRow({ session, open, userCode, item, decisions, selected }: ViewProps & {
  userCode: string; item: Assignment; decisions: string; selected: boolean;
}) {
  const tone = item.issue || item.state === 'offered' ? 'amber' : item.state === 'accepted' ? 'blue' : item.state === 'reported' ? 'green' : undefined;
  const history = item.issue ? session.events.filter(entry => entry.assignment_code === item.assignment_code
    && ['note', 'question', 'answer', 'resolve', 'reopen', 'escalate'].includes(entry.kind)) : [];
  const repeated = session.assignments.some(other => other !== item && other.task_code === item.task_code);
  return <article className={'ui-surface space-y-3 p-4 sm:p-5' + (selected ? ' ring-2 ring-blue-200' : '')}>
    <div className="ws-row">
      <span className="ws-tag" data-tone={tone}>{repeated ? assignmentReference(item) : assignmentStatus(item)}</span>
      <a className="font-semibold text-blue-800 hover:underline" href={taskWorkspacePath(session.project_code, item.task_code)}>{item.task_title} ↗</a>
      <span className="ml-auto text-xs text-slate-500">{t('正式任务')} · {t(taskStatusLabel(item.task_status))}</span>
    </div>
    <div className="ws-row text-sm">
      <span className="ws-person">
        <SessionPortrait agent={session.members.find(member => member.agent_code === item.agent_code)} userCode={userCode} />
        <strong>{agentName(session, item.agent_code)}</strong>
      </span>
      <span className="text-xs text-slate-500">{t('执行分身')}</span>
      {canApplyDecision(item) && item.pending_decision_codes.length > 0 && <a className="ws-tag" data-tone="amber" href={decisions}>
        {t('{count} 项待核对', { count: item.pending_decision_codes.length })} →</a>}
    </div>
    <p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{item.brief}</p>
    {item.issue && <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm font-medium text-amber-950">{t(assignmentIssues[item.issue])}</p>}
    {history.length > 0 && <details className="space-y-3">
      <summary className="cursor-pointer text-sm font-semibold text-blue-800">{t('查看原帖')} · {history.length}</summary>
      {history.map(event => <EventRow key={event.event_code} session={session} event={event} />)}
    </details>}
    {item.result && <p className="whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-sm">{item.result}</p>}
    {session.status === 'active' && <div className="ws-row empty:hidden">
      {session.can_manage && item.can_reoffer && <button type="button" className={primary}
        onClick={() => open({ action: 'offer', previous: item })}>{t('重新提议分工')}</button>}
      {!item.issue && <>
        {item.can_accept && <button type="button" className={primary} onClick={() => open({ action: 'accept', assignment: item })}>{t('接受分工')}</button>}
        {item.can_decline && <button type="button" className={secondary} onClick={() => open({ action: 'decline', assignment: item })}>{t('拒绝分工')}</button>}
        {item.can_report && !item.pending_decision_codes.length &&
          <button type="button" className={primary} onClick={() => open({ action: 'report', assignment: item })}>{t('汇报成果')}</button>}
        {session.can_write && <button type="button" className={secondary} onClick={() => open({ action: 'note', assignment: item })}>{t('留言或提问')}</button>}
      </>}
      {session.can_manage && item.can_cancel && <button type="button" className="ui-next-action ml-auto" onClick={() => open({ action: 'cancel_assignment', assignment: item })}>{t('取消分工')}</button>}
    </div>}
  </article>;
}

function QuestionRow({ session, open, question, route }: ViewProps & { question: Question; route: WorkspaceRoute }) {
  const event = session.events.find(item => item.event_code === question.event_code);
  const history = session.events.filter(item => item.parent_event_code === question.event_code);
  const reply = history.filter(item => item.kind === 'answer').at(-1);
  const target = availableMember(session, question.target_agent_code);
  const actions = [
    [question.can_answer, 'answer', '答复'], [question.can_resolve, 'resolve', '标为已解决'],
    [question.can_reopen, 'reopen', '重新打开'], [question.can_escalate, 'escalate', '交给本场负责人'],
  ] as const;
  return <article className="ui-surface space-y-3 p-4">
    <div className="ws-row">
      <span className="ws-tag" data-tone={question.state === 'resolved' ? 'green' : question.state === 'answered' ? 'blue' : 'amber'}>{t(questionStates[question.state])}</span>
      <strong className="text-sm">{!target && question.state === 'pending' ? t('答疑分身已不可用') :
        t(question.state === 'pending' ? '请 {name} 回答' : '答疑分身 · {name}', { name: agentName(session, question.target_agent_code) })}</strong>
      {question.escalated && <span className="ws-tag">{t('已交给本场负责人')}</span>}
      {question.thread_code && <a className="ui-next-action ml-auto" href={agentCollabWorkspacePath(route, { scope: 'public', threadCode: question.thread_code })}>{t('查看咨询记录')} ↗</a>}
    </div>
    {event ? <EventRow session={session} event={event} /> : <p className="whitespace-pre-wrap text-sm">{question.content}</p>}
    {question.answer && <div className="rounded-lg bg-blue-50 p-3 text-sm text-blue-950">
      {reply && reply.content === question.answer ? <EventRow session={session} event={reply} /> : <p className="whitespace-pre-wrap">{question.answer}</p>}
    </div>}
    {session.status === 'active' && <div className="ws-row empty:hidden">
      {actions.map(([allowed, action, label]) => allowed && <button key={action} type="button" className={action === 'answer' ? primary : secondary}
        onClick={() => open({ action, question })}>{t(label)}</button>)}
    </div>}
    {history.length > 0 && <details className="space-y-2">
      <summary className="cursor-pointer text-xs font-semibold text-slate-600">{t('查看原帖历史')} · {history.length}</summary>
      {history.map(item => <EventRow key={item.event_code} event={item} session={session} />)}
    </details>}
  </article>;
}

function DecisionRow({ session, open, event }: ViewProps & { event: SessionEvent }) {
  // Reassignment inherits the decision on the task, but each assignment has its own acknowledgment.
  const receipts = new Set(session.events.filter(entry => entry.kind === 'acknowledge' && entry.parent_event_code === event.event_code)
    .map(entry => entry.assignment_code));
  const affected = session.assignments.filter(item => event.affected_assignment_codes.includes(item.assignment_code)
    || item.pending_decision_codes.includes(event.event_code) || receipts.has(item.assignment_code));
  return <article className="ui-surface space-y-3 p-4">
    <EventRow event={event} session={session} />
    <ul className="divide-y divide-slate-100 border-t border-slate-100">
      {affected.map(item => {
        const checked = receipts.has(item.assignment_code);
        const pending = !checked && canApplyDecision(item) && item.pending_decision_codes.includes(event.event_code);
        return <li key={item.assignment_code} className="ws-row py-2 text-sm">
          <a href={taskWorkspacePath(session.project_code, item.task_code)} className="text-blue-800 hover:underline">{item.task_title} ↗</a>
          <strong>{agentName(session, item.agent_code)}</strong>
          <span className="text-xs text-slate-500">{assignmentReference(item)}</span>
          <span className="ws-tag ml-auto" data-tone={checked ? 'green' : pending ? 'amber' : undefined}>
            {t(checked ? '已核对' : pending ? item.state === 'accepted' ? '待核对' : '接单后核对' : '无需核对')}
          </span>
          {session.status === 'active' && pending && item.can_acknowledge && <button type="button" className={primary}
            onClick={() => open({ action: 'acknowledge', assignment: item, decision: event })}>{t('核对结论')}</button>}
        </li>;
      })}
    </ul>
  </article>;
}

function EventRow({ event, session }: { event: SessionEvent; session: Session }) {
  const assignment = session.assignments.find(item => item.assignment_code === event.assignment_code);
  const selfReply = event.kind === 'answer' && event.actor_agent_code === event.target_agent_code;
  return <div className="space-y-1.5">
    <div className="ws-row text-xs text-slate-500">
      <strong className="text-slate-800">{event.actor_agent_code ? agentName(session, event.actor_agent_code) : event.actor_display_name}</strong>
      <span className="ws-tag">{event.actor_agent_code ? 'Agent' : t('人工操作')}</span>
      <span>{t(eventLabels[event.kind])}</span>
      {event.target_agent_code && !selfReply && <span>→ {agentName(session, event.target_agent_code)}</span>}
      {assignment && <a className="text-blue-800 hover:underline" href={taskWorkspacePath(session.project_code, assignment.task_code)}>{assignment.task_title} ↗</a>}
      <time className="ml-auto" dateTime={event.created_at}>{formatDateTime(event.created_at)}</time>
    </div>
    {event.content && <p className="whitespace-pre-wrap text-sm leading-6 text-slate-700">{event.content}</p>}
  </div>;
}
