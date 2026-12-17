import { sql } from 'drizzle-orm';
import { accessibleProjects, isProjectManager } from '@team-synergy/application';
import {
  AGENT_ONLINE_HEARTBEAT_TTL_MS,
  type AgentCollaborationAction, type CreateAgentCollaboration,
  type AgentCollaborationAssignment as Assignment, type AgentCollaborationDetail as Detail,
  type AgentCollaborationEvent as Event, type AgentCollaborationMember as Member,
  type AgentCollaborationOptions, type AgentCollaborationQuestion as Question,
  type AgentCollaborationSummary as Summary, type AgentCollaborationTaskOption as TaskOption,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';
import { projectAccess, rows, type Actor, type CollabProject } from './agent-collab-read.js';
import type { AgentTx } from './agent-identity.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

type Person = Member & { id: string };
type SessionRow = Omit<Summary, 'members' | 'task_count' | 'pending_count'> & { id: string };
type EventRow = Event & { id: string; session_id: string; thread_code: string | null; reply: Event | null };
type Job = Omit<Assignment, 'can_accept' | 'can_decline' | 'can_cancel' | 'can_report' |
  'can_acknowledge' | 'pending_decision_codes' | 'issue'> & { id: string; session_id: string; assignee_user_code: string | null };
export type SessionContext = Awaited<ReturnType<typeof sessionContext>>;
export type SessionStart = Omit<CreateAgentCollaboration, 'project_code'> & { action: 'start' };

export function unavailable(message = '当前身份无权执行该会话操作'): never {
  throw new DomainError('forbidden', message);
}

export function conflict(message: string): never {
  throw new DomainError('conflict', message);
}

export async function sessionContext(tx: AgentTx, actor: Actor, projectCode: string,
  write?: AgentCollaborationAction | SessionStart, grant?: RemoteMcpGrant) {
  const project = await projectAccess(tx, actor, projectCode, write ? 'write' : 'read');
  if (write) await grant?.authorizeAgentWrite?.(tx);
  return scopedSessionContext(tx, actor, project, write, grant);
}

async function scopedSessionContext(tx: AgentTx, actor: Actor, project: CollabProject,
  write?: AgentCollaborationAction | SessionStart, grant?: RemoteMcpGrant) {
  // Lock the participants and their shares until commit, including invitees. A concurrent revocation
  // can invalidate the proposed target while this command waits; do not rely on a previously read card.
  const explicit = new Set<string>();
  if (grant?.agentCode) explicit.add(grant.agentCode);
  if (write?.action === 'start') {
    explicit.add(write.initiator_agent_code);
    for (const code of write.member_agent_codes) explicit.add(code);
  } else if (write?.action === 'roundtable') {
    for (const code of write.target_agent_codes) explicit.add(code);
    if (write.via_agent_code) explicit.add(write.via_agent_code);
  } else if (write && 'target_agent_code' in write) explicit.add(write.target_agent_code);
  const requested = explicit.size ? sql`a.code in (${sql.join([...explicit].map(code => sql`${code}`), sql`,`)})` : sql`false`;
  const joined = write && write.action !== 'start' ? sql`exists(select 1 from agent_collaborations s
    join agent_collaboration_members m on m.collaboration_id=s.id where s.project_id=${project.id}
    and s.code=${write.collaboration_code} and m.agent_id=a.id)` : sql`false`;
  // Effective project membership includes team access and explicit overrides. A binding by itself is insufficient.
  const eligible = accessibleProjects(tx, sql`${schema.users.id} = a.principal_id`, 'write');
  const people = await rows<Person>(tx, sql`
    select a.id::text, a.code agent_code, u.code owner_user_code, u.display_name owner_display_name,
      a.display_name, a.handle, case when a.principal_id=${actor.id} then a.portrait end portrait,
      true as available, coalesce(a.last_heartbeat_at > now() - ${AGENT_ONLINE_HEARTBEAT_TTL_MS} * interval '1 millisecond',false) online,
      (a.principal_id=${actor.id} ${grant ? sql`and a.code=${grant.agentCode}` : sql``}) is_mine
    from registered_agents a join users u on u.id=a.principal_id
    join project_agent_bindings b on b.agent_id=a.id and b.project_id=${project.id} and b.enabled
    where a.revoked_at is null and u.status='active' and u.deleted_at is null and not u.pending_deletion and not u.must_change_password
      and exists(select 1 from ${eligible} where ${eligible.projectId}=${project.id})
    ${write ? sql`and (${requested} or ${joined}) order by a.id for share of a,b,u` : sql`order by a.handle_key,a.id`}`);
  const directory = new Map(people.map(person => [person.agent_code, person]));
  const acting = grant?.agentCode ? directory.get(grant.agentCode) : undefined;
  if (grant && !acting?.is_mine) unavailable('当前分身未获准参与该项目');
  return { tx, actor, project, grant, acting, directory };
}

function memberView({ id: _id, ...person }: Person): Member {
  return person;
}

export function canOffer(status: string) {
  return !['cancelled', 'submitted', 'verified', 'closed'].includes(status);
}

export async function sessionOptions(ctx: SessionContext): Promise<AgentCollaborationOptions> {
  const { tx, project, directory } = ctx;
  const tasks = await rows<TaskOption>(tx, sql`
    select t.code task_code,t.title,t.status,u.code assignee_user_code,not exists (
      select 1 from agent_collaboration_tasks x where x.task_id=t.id and x.state in ('offered','accepted')
    ) can_offer from tasks t join features f on f.id=t.feature_id
    left join users u on u.id=t.assignee_principal_id where f.project_id=${project.id}
    order by t.id desc`);
  const agents = [...directory.values()].map(memberView);
  return { agents, tasks: tasks.map(t => ({ ...t, can_offer: project.canWrite && t.can_offer && canOffer(t.status) })),
    can_start: project.canWrite && agents.some(a => a.is_mine) };
}

function questionsFor(events: Event[], threads: Map<string, string>, lead: string, canWrite: boolean, canManage: boolean,
  mine: (code: string) => boolean, ctx: SessionContext) {
  const questions = new Map<string, Question>();
  const origins = new Map<string, Event>();
  for (const e of events) {
    if (e.kind === 'accept_transfer' && e.target_agent_code) {
      for (const q of questions.values()) {
        if (q.escalated && q.state === 'pending') q.target_agent_code = e.target_agent_code;
      }
      continue;
    }
    if (e.kind === 'question' && e.target_agent_code) {
      origins.set(e.event_code, e);
      questions.set(e.event_code, {
        event_code: e.event_code, assignment_code: e.assignment_code, target_agent_code: e.target_agent_code,
        ...(e.parent_event_code && { roundtable_event_code: e.parent_event_code }),
        content: e.content, state: 'pending', escalated: false, thread_code: threads.get(e.event_code) ?? null,
        answer: null, can_answer: false, can_resolve: false, can_reopen: false, can_escalate: false,
      });
      continue;
    }
    const question = e.parent_event_code && questions.get(e.parent_event_code);
    if (!question) continue;
    if (e.kind === 'answer') {
      question.state = 'answered';
      question.answer = e.content;
    } else if (e.kind === 'resolve') {
      question.state = 'resolved';
    } else if (e.kind === 'reopen' || e.kind === 'escalate') {
      question.state = 'pending';
      question.answer = null;
      question.escalated = e.kind === 'escalate';
      question.target_agent_code = e.target_agent_code ?? lead;
      // The original consultation remains readable even when its delivery was superseded.
      question.thread_code = threads.get(e.event_code) ?? question.thread_code;
    }
  }
  let pending = 0;
  for (const q of questions.values()) {
    const origin = origins.get(q.event_code);
    const author = origin?.actor_user_code === ctx.actor.code && (!ctx.acting || origin.actor_agent_code === ctx.acting.agent_code);
    const addressed = mine(q.target_agent_code);
    q.can_answer = canWrite && addressed && q.state === 'pending';
    q.can_resolve = canWrite && (author || canManage) && q.state !== 'resolved';
    q.can_reopen = canWrite && (author || canManage) && q.state === 'resolved';
    q.can_escalate = canWrite && (author || addressed || canManage) && !q.escalated &&
      q.target_agent_code !== lead && q.state !== 'resolved';
    const lostRecipient = q.state === 'pending' && !ctx.directory.has(q.target_agent_code);
    const lostAuthor = origin?.actor_agent_code && !ctx.directory.has(origin.actor_agent_code);
    if (q.can_answer || (q.can_resolve && (lostRecipient || (q.state === 'answered' && (author || lostAuthor))))) pending++;
  }
  return { questions: [...questions.values()], pending };
}

function sessionView(ctx: SessionContext, row: SessionRow, memberCodes: string[], jobs: Job[], history: EventRow[]) {
  const { id, ...session } = row;
  const { directory, project, grant, acting } = ctx;
  const members = memberCodes.map(agent_code => {
    const live = directory.get(agent_code);
    // Keep the historical reference without exposing a profile after it is unshared.
    return live ? memberView(live) : { agent_code, display_name: '', handle: '', owner_user_code: '', owner_display_name: '',
      available: false, online: false, is_mine: false, portrait: null };
  });
  const mine = (code: string) => directory.get(code)?.is_mine === true;
  const can_write = project.canWrite && session.status === 'active' && (!acting || memberCodes.includes(acting.agent_code));
  const can_manage = can_write && mine(session.lead_agent_code);
  const recover = can_write && !grant && isProjectManager(project.role) && !directory.has(session.lead_agent_code);
  const pendingLead = session.pending_lead_agent_code;
  const can_accept_transfer = can_write && !!pendingLead && mine(pendingLead);
  const can_transfer = (can_manage || recover) && !pendingLead;
  const can_cancel_transfer = (can_manage || recover) && !!pendingLead;
  // Decisions apply to the formal work in this session. An acknowledgment belongs only to the
  // particular assignment that gave it, even if the same agent accepts the replacement.
  const taskByJob = new Map(jobs.map(j => [j.assignment_code, j.task_code]));
  const decisions = new Map<string, Set<string>>();
  const checked = new Map<string, Set<string>>();
  const threads = new Map<string, string>();
  const events: Event[] = [];
  const posts = new Map<string, Event>();
  for (const { id: _id, session_id: _session, thread_code, reply, ...event } of history) {
    if (thread_code) threads.set(event.event_code, thread_code);
    if (event.kind === 'roundtable') {
      event.via_agent_code = event.target_agent_code;
      event.target_agent_code = null;
      event.target_agent_codes = [];
      posts.set(event.event_code, event);
    }
    if (event.kind === 'question' && event.parent_event_code && event.target_agent_code) {
      const post = posts.get(event.parent_event_code);
      if (!post) throw new Error('Roundtable post missing');
      post.target_agent_codes?.push(event.target_agent_code);
      event.content = post.content;
    }
    events.push(event);
    if (reply) events.push(reply);
    if (event.kind === 'decision') for (const code of event.affected_assignment_codes) {
      const task = taskByJob.get(code);
      if (task) {
        const applicable = decisions.get(task) ?? new Set<string>();
        applicable.add(event.event_code);
        decisions.set(task, applicable);
      }
    }
    if (event.kind === 'acknowledge' && event.assignment_code && event.parent_event_code) {
      const acknowledged = checked.get(event.assignment_code) ?? new Set<string>();
      acknowledged.add(event.parent_event_code);
      checked.set(event.assignment_code, acknowledged);
    }
  }
  const { questions, pending } = questionsFor(events, threads, session.lead_agent_code, can_write, can_manage, mine, ctx);
  // An offline agent is still eligible. Only a lost project share or role needs human recovery.
  const needsTransfer = pendingLead ? can_cancel_transfer && !directory.has(pendingLead) : recover;
  let pending_count = pending + Number(can_accept_transfer || needsTransfer);
  const assignments: Assignment[] = jobs.map(({ id: _id, session_id: _session, assignee_user_code, ...job }) => {
    const offered = job.state === 'offered', accepted = job.state === 'accepted';
    const executor = can_write && mine(job.agent_code);
    const agent = directory.get(job.agent_code);
    const issue: Assignment['issue'] = !offered && !accepted ? null
      : !agent ? 'agent_unavailable'
      : job.task_status === 'cancelled' ? 'task_cancelled'
      : assignee_user_code && assignee_user_code !== agent.owner_user_code ? 'task_reassigned'
      : offered && !canOffer(job.task_status) ? 'task_no_longer_open' : null;
    const pending_decision_codes = !issue && (offered || accepted)
      ? [...decisions.get(job.task_code) ?? []].filter(code => !checked.get(job.assignment_code)?.has(code)) : [];
    const can_acknowledge = executor && accepted && pending_decision_codes.length > 0;
    const can_reoffer = can_manage && job.can_reoffer && canOffer(job.task_status);
    if (can_reoffer || (issue && can_manage)) pending_count++;
    if (!issue && executor && (offered || accepted)) pending_count += can_acknowledge ? pending_decision_codes.length : 1;
    return { ...job, issue, pending_decision_codes, can_acknowledge, can_reoffer,
      can_accept: !issue && executor && !grant && offered,
      can_decline: !issue && executor && offered, can_cancel: can_manage && (offered || accepted),
      can_report: !issue && executor && accepted && !pending_decision_codes.length };
  });
  const can_close = can_manage && !pendingLead && questions.every(q => q.state === 'resolved')
    && assignments.every(a => a.state !== 'offered' && a.state !== 'accepted');
  if (can_close && assignments.some(a => a.state === 'reported')) pending_count++;
  if (history.some(e => e.reply)) events.sort((a,b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const summary: Summary = { ...session, members, task_count: new Set(jobs.map(j => j.task_code)).size, pending_count };
  // Per-person receipts stay addressable in questions, but never repeat the public post in the chat.
  const timeline = posts.size ? events.filter(e => e.kind !== 'question' || !e.parent_event_code) : events;
  const detail: Detail = { ...summary, assignments, events: timeline, questions, can_write, can_manage, can_transfer,
    can_accept_transfer, can_cancel_transfer, can_close };
  return { id: BigInt(id), summary, detail, jobs, history };
}

function groupBySession<T extends { session_id: string }>(records: T[]) {
  const byId = new Map<string, T[]>();
  for (const row of records) {
    const items = byId.get(row.session_id) ?? [];
    items.push(row);
    byId.set(row.session_id, items);
  }
  return byId;
}

function relevantTo(actor: Actor, project: CollabProject, directory?: SessionContext['directory']) {
  // A manager may need to nominate a replacement without having joined the session.
  const manager = isProjectManager(project.role);
  if (manager && !directory?.size) return sql`s.status='active'`;
  const needsManager = manager && directory
    ? sql`s.lead_agent_id not in (${sql.join([...directory.values()].map(a => sql`${a.id}`), sql`,`)})` : sql`false`;
  return sql`s.status='active' and (
    ${needsManager} or exists(select 1 from agent_collaboration_members m join registered_agents a on a.id=m.agent_id
      where m.collaboration_id=s.id and a.principal_id=${actor.id})
    or exists(select 1 from agent_collaboration_events e where e.collaboration_id=s.id
      and e.kind='question' and e.actor_principal_id=${actor.id}))`;
}

async function readSessions(ctx: SessionContext, filter: { code?: string; task?: string; lock?: boolean; personal?: boolean }) {
  const { tx, project } = ctx;
  const sessions = await rows<SessionRow>(tx, sql`
    select s.id::text,s.code collaboration_code,p.code project_code,s.title,s.status,
      i.code initiator_agent_code,l.code lead_agent_code,n.code pending_lead_agent_code,s.lead_revision,
      u.code creator_user_code,s.created_at,s.updated_at
    from agent_collaborations s join projects p on p.id=s.project_id
    join registered_agents i on i.id=s.initiator_agent_id join registered_agents l on l.id=s.lead_agent_id
    left join registered_agents n on n.id=s.pending_lead_agent_id join users u on u.id=s.creator_principal_id
    where s.project_id=${project.id}
    ${filter.personal ? sql`and ${relevantTo(ctx.actor, project, ctx.directory)}` : sql``}
    ${filter.code ? sql`and s.code=${filter.code}` : sql``}
    ${filter.task ? sql`and exists(select 1 from agent_collaboration_tasks x join tasks t on t.id=x.task_id
      join features f on f.id=t.feature_id and f.project_id=s.project_id
      where x.collaboration_id=s.id and t.code=${filter.task})` : sql``}
    order by s.updated_at desc,s.id desc ${filter.lock ? sql`for update of s` : sql``}`);
  if (!sessions.length) return [];
  const ids = sql.join(sessions.map(s => sql`${s.id}`), sql`,`);
  const members = groupBySession(await rows<{ session_id: string; agent_code: string }>(tx, sql`
    select m.collaboration_id::text session_id,a.code agent_code from agent_collaboration_members m
    join registered_agents a on a.id=m.agent_id where m.collaboration_id in (${ids}) order by m.created_at,a.id`));
  const jobs = groupBySession(await rows<Job>(tx, sql`
    select j.id::text,j.collaboration_id::text session_id,j.code assignment_code,a.code agent_code,
      t.code task_code,t.title task_title,t.status task_status,u.code assignee_user_code,j.state,
      (j.state='declined' and not exists (select 1 from agent_collaboration_tasks later
        where later.collaboration_id=j.collaboration_id and later.task_id=j.task_id and later.id>j.id)
        and not exists (select 1 from agent_collaboration_tasks busy
          where busy.task_id=j.task_id and busy.state in ('offered','accepted'))) can_reoffer,
      ${filter.code ? sql`j.brief,j.result` : sql`'' brief,null as result`},j.created_at,j.updated_at
    from agent_collaboration_tasks j join registered_agents a on a.id=j.agent_id
    join tasks t on t.id=j.task_id join features f on f.id=t.feature_id and f.project_id=${project.id}
    left join users u on u.id=t.assignee_principal_id where j.collaboration_id in (${ids}) order by j.id
    ${filter.lock ? sql`for share of t,f` : sql``}`));
  // A completed reply is visible in the original question without copying text into a second stored transcript.
  const history = groupBySession(await rows<EventRow>(tx, sql`
    select e.id::text,e.collaboration_id::text session_id,e.code event_code,e.kind,
      ${filter.code ? sql`e.content` : sql`'' content`},u.code actor_user_code,u.display_name actor_display_name,
      a.code actor_agent_code,r.code target_agent_code,j.code assignment_code,p.code parent_event_code,
      e.affected_assignment_codes,e.created_at,th.code thread_code,
      case when m.id is not null then jsonb_build_object(
        'event_code',m.code,'kind','answer','content',${filter.code ? sql`m.content` : sql`''::text`},
        'actor_user_code',ru.code,'actor_display_name',ru.display_name,'actor_agent_code',r.code,
        'target_agent_code',a.code,'assignment_code',j.code,'parent_event_code',case when e.kind='question' then e.code else coalesce(p.code,e.code) end,
        'affected_assignment_codes','[]'::jsonb,'created_at',m.created_at) end reply
    from agent_collaboration_events e join users u on u.id=e.actor_principal_id
    left join registered_agents a on a.id=e.actor_agent_id left join registered_agents r on r.id=e.target_agent_id
    left join users ru on ru.id=r.principal_id left join agent_collaboration_tasks j on j.id=e.assignment_id
    left join agent_collaboration_events p on p.id=e.parent_event_id
    left join a2a_tasks d on d.id=e.a2a_task_id and d.target_agent_id=r.id
    left join a2a_threads th on th.id=d.thread_id and th.visibility='public' and th.project_id=${project.id}
    left join lateral (
      select msg.id,msg.code,msg.content,msg.created_at from a2a_messages msg
      where msg.a2a_task_id=d.id and msg.thread_id=th.id and msg.sender_agent_id=d.target_agent_id
        and d.a2a_state='completed' and msg.kind='agent_message' and msg.protocol_meta like 'a2a.reply%'
      order by msg.id desc limit 1
    ) m on true
    where e.collaboration_id in (${ids})
    ${filter.code ? sql`` : sql`and e.kind in ('roundtable','question','answer','resolve','reopen','escalate','decision','acknowledge','accept_transfer')`}
    order by e.id`));
  return sessions.map(s => sessionView(ctx, s, (members.get(s.id) ?? []).map(m => m.agent_code),
    jobs.get(s.id) ?? [], history.get(s.id) ?? []));
}

export async function sessionList(ctx: SessionContext, task?: string) {
  return { sessions: (await readSessions(ctx, { task })).map(view => view.summary) };
}

// The shell already polls the collaboration badge. Skip the roster and timeline for projects with
// no open sessions, and count each session only once regardless of its number of items.
export async function pendingSessionCount(tx: AgentTx, actor: Actor, project: CollabProject) {
  if (!project.canWrite) return 0;
  const [active] = await rows(tx, sql`select 1 from agent_collaborations s
    where s.project_id=${project.id} and ${relevantTo(actor, project)} limit 1`);
  if (!active) return 0;
  const ctx = await scopedSessionContext(tx, actor, project);
  return (await readSessions(ctx, { personal: true })).filter(v => v.summary.pending_count > 0).length;
}

export async function sessionByCode(ctx: SessionContext, code: string, lock = false) {
  const [view] = await readSessions(ctx, { code, lock });
  if (!view) throw new DomainError('not_found', '工作会话不存在');
  return view;
}
