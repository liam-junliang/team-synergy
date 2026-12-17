import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createPublicCode } from '@team-synergy/application';
import {
  AgentCollaborationToolInputSchema, type AgentCollaborationAction as Action, type AgentCollaborationToolInput,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { checkTextBudget, refreshThreadStatus, sendAgentMessage } from './a2a-messaging.js';
import { humanActor, rows } from './agent-collab-read.js';
import { agentOutputBytes } from './remote-mcp-output.js';
import {
  canOffer, conflict, sessionByCode, sessionContext, sessionList, sessionOptions, unavailable, type SessionContext, type SessionStart as Start,
} from './agent-collaboration-view.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

const { agentCollaborations: sessions, agentCollaborationMembers: members,
  agentCollaborationTasks: jobs, agentCollaborationEvents: events } = schema;
type View = Awaited<ReturnType<typeof sessionByCode>>;
type EventData = Pick<typeof events.$inferInsert, 'assignment_id' | 'target_agent_id' | 'affected_assignment_codes' |
  'a2a_task_id' | 'parent_event_id' | 'content'>;

function person(ctx: SessionContext, code: string, view?: View) {
  const agent = ctx.directory.get(code);
  if (!agent || (view && !view.detail.members.some(m => m.agent_code === code))) unavailable('请选择本项目中可参与协作的分身');
  return { id: BigInt(agent.id), owner: agent.owner_user_code, mine: agent.is_mine };
}

async function start(ctx: SessionContext, input: Start) {
  const initiator = person(ctx, input.initiator_agent_code);
  if (!initiator.mine) unavailable('只能从自己的分身发起协作');
  const participants = [...new Set([input.initiator_agent_code, ...input.member_agent_codes])].map(code => person(ctx, code));
  const [session] = await ctx.tx.insert(sessions).values({
    code: createPublicCode(), title: input.title, project_id: ctx.project.id, creator_principal_id: ctx.actor.id,
    initiator_agent_id: initiator.id, lead_agent_id: initiator.id,
  }).returning();
  if (!session) throw new Error('Session creation failed');
  await ctx.tx.insert(members).values(participants.map(a => ({ agent_id: a.id, collaboration_id: session.id })));
  return { id: session.id, code: session.code, data: { content: input.title, target_agent_id: initiator.id } };
}

async function offer(ctx: SessionContext, view: View, input: Extract<Action, { action: 'offer' }>): Promise<EventData> {
  if (!view.detail.can_manage) unavailable();
  const target = person(ctx, input.target_agent_code, view);
  const [task] = await rows<{ id: string; status: string; owner: string | null }>(ctx.tx, sql`
    select t.id::text,t.status,u.code as owner from tasks t join features f on f.id=t.feature_id
    left join users u on u.id=t.assignee_principal_id
    where t.code=${input.task_code} and f.project_id=${ctx.project.id} for share of t,f`);
  if (!task) throw new DomainError('not_found', '项目任务不存在');
  if (!canOffer(task.status)) conflict('该任务当前不能分工');
  if (task.owner && task.owner !== target.owner) conflict('执行分身与正式任务的归属账号不一致');
  const [job] = await ctx.tx.insert(jobs).values({ code: createPublicCode(), collaboration_id: view.id,
    task_id: BigInt(task.id), agent_id: target.id, brief: input.brief }).onConflictDoNothing().returning({ id: jobs.id });
  if (!job) conflict('该任务已有待接单或执行中的分工');
  return { assignment_id: job.id, target_agent_id: target.id, content: input.brief };
}

function assignment(view: View, code: string) {
  const job = view.jobs.find(a => a.assignment_code === code);
  const state = view.detail.assignments.find(a => a.assignment_code === code);
  if (!job || !state) throw new DomainError('not_found', '本场分工不存在');
  return { ...state, id: BigInt(job.id) };
}

type ResponseAction = Extract<Action, { action: 'accept' | 'decline' | 'report' | 'cancel_assignment' }>;
async function respond(ctx: SessionContext, view: View, input: ResponseAction): Promise<EventData> {
  const job = assignment(view, input.assignment_code);
  const cancel = input.action === 'cancel_assignment';
  if (cancel ? !view.detail.can_manage : !ctx.directory.get(job.agent_code)?.is_mine) unavailable();
  if (input.action === 'accept' && ctx.grant) unavailable('接单需要所属用户在网页确认');
  const [allowed, state] = ({
    accept: [job.can_accept, 'accepted'], decline: [job.can_decline, 'declined'],
    cancel_assignment: [job.can_cancel, 'cancelled'], report: [job.can_report, 'reported'],
  } as const)[input.action];
  if (!allowed) conflict('分工状态或正式任务归属已变化，或仍有待核对的决定');
  const content = 'content' in input ? input.content ?? '' : '';
  await ctx.tx.update(jobs).set({ state, result: content || null, updated_at: new Date() }).where(eq(jobs.id, job.id));
  // An assignment is a coordination record. Claiming a Run, submitting a delivery and accepting it remain separate operations.
  const recipient = cancel ? job.agent_code : view.detail.lead_agent_code;
  return { assignment_id: job.id, target_agent_id: await memberId(ctx, view, recipient), content };
}

// An inactive member may remain the historical addressee of a cancellation or report.
async function memberId(ctx: SessionContext, view: View, code: string) {
  const [row] = await ctx.tx.select({ id: members.agent_id }).from(members)
    .innerJoin(schema.registeredAgents, eq(schema.registeredAgents.id, members.agent_id))
    .where(and(eq(members.collaboration_id, view.id), eq(schema.registeredAgents.code, code)));
  if (!row) throw new DomainError('not_found', '会话成员不存在');
  return row.id;
}

async function handoff(ctx: SessionContext, view: View,
  input: Extract<Action, { action: 'transfer' | 'accept_transfer' | 'decline_transfer' | 'cancel_transfer' }>): Promise<EventData> {
  const { detail } = view;
  const request = input.action === 'transfer';
  const accept = input.action === 'accept_transfer';
  if (request ? !detail.can_transfer : input.action === 'cancel_transfer' ? !detail.can_cancel_transfer : !detail.can_accept_transfer) {
    unavailable('请核对当前负责人和待接任分身');
  }
  const code = request ? input.target_agent_code : detail.pending_lead_agent_code;
  if (!code || code === detail.lead_agent_code) conflict('请选择其他分身接任');
  const target = input.action === 'cancel_transfer' ? await memberId(ctx, view, code) : person(ctx, code, view).id;
  await ctx.tx.update(sessions).set({
    ...(accept ? { lead_agent_id: target } : {}), pending_lead_agent_id: request ? target : null,
    lead_revision: detail.lead_revision + 1,
  }).where(eq(sessions.id, view.id));
  return { content: '', target_agent_id: target };
}

// Match the thread -> task lock order of replyAgentTask. Read the current answer again after acquiring both locks.
async function lockDeliveries(ctx: SessionContext, input: Action) {
  if (!('event_code' in input) || input.action === 'acknowledge') return [];
  const linked = await rows<{ id: string; thread_id: string }>(ctx.tx, sql`
    select d.id::text,d.thread_id::text from agent_collaborations s
    join agent_collaboration_events q on q.collaboration_id=s.id and q.code=${input.event_code} and q.kind='question'
    join agent_collaboration_events e on e.collaboration_id=s.id and (e.id=q.id or e.parent_event_id=q.id)
    join a2a_tasks d on d.id=e.a2a_task_id join a2a_threads t on t.id=d.thread_id and t.project_id=s.project_id
    where s.project_id=${ctx.project.id} and s.code=${input.collaboration_code} order by t.id for update of t`);
  if (!linked.length) return [];
  return ctx.tx.select({ id: schema.a2aTasks.id, thread: schema.a2aTasks.thread_id }).from(schema.a2aTasks)
    .where(and(inArray(schema.a2aTasks.id, linked.map(d => BigInt(d.id))),
      inArray(schema.a2aTasks.a2a_state, ['submitted', 'working', 'input-required']))).for('update');
}

async function cancelDeliveries(ctx: SessionContext, deliveries: Awaited<ReturnType<typeof lockDeliveries>>) {
  for (const delivery of deliveries) {
    await ctx.tx.update(schema.a2aTasks).set({ a2a_state: 'canceled', unread_by_target: false,
      automatic_retry_at: null, automatic_session_id: null, automatic_lease_until: null, updated_at: new Date() })
      .where(eq(schema.a2aTasks.id, delivery.id));
    await refreshThreadStatus(ctx.tx, delivery.thread);
  }
}

type Ask = Extract<Action, { action: 'question' | 'roundtable' }>;
type Questions = { root: EventData; recipients: EventData[] };

async function ask(ctx: SessionContext, view: View, input: Ask): Promise<Questions> {
  const job = input.assignment_code ? assignment(view, input.assignment_code) : undefined;
  if (ctx.acting && job && !view.detail.can_manage && job.agent_code !== ctx.acting.agent_code) unavailable();
  const targets = new Set(input.action === 'question' ? [input.target_agent_code] : input.target_agent_codes);
  const via = input.action === 'roundtable' ? input.via_agent_code : undefined;
  const relay = via ? person(ctx, via, view) : undefined;
  if (via && (ctx.grant || !relay?.mine)) unavailable('只能选择本人在场的分身转交提问');
  const sender = ctx.grant ?? (via ? { agentCode: via, principalCode: ctx.actor.code,
    projectCode: ctx.project.code, allowTaskWrite: false } : undefined);
  if (sender?.agentCode && targets.has(sender.agentCode)) conflict('请选择其他成员答疑');
  const recipients = [...targets].map(code => ({ code, target: person(ctx, code, view) }));
  if (view.detail.questions.some(q => q.state !== 'resolved' && q.assignment_code === (input.assignment_code ?? null)
    && targets.has(q.target_agent_code) && q.content === input.content)) {
    conflict('同一问题仍在处理中，请查看原帖');
  }
  // One transaction covers the public post and all independent deliveries. Unmentioned members
  // read the same timeline; neither plain text mentions nor replies start additional consultations.
  const questions: EventData[] = [];
  for (const { code, target } of recipients) {
    const data: EventData = { content: input.action === 'question' ? input.content : '',
      target_agent_id: target.id, assignment_id: job?.id };
    if (sender) {
      const receipt = await sendAgentMessage(ctx.tx, sender, { projectCode: ctx.project.code, visibility: 'public',
        target_agent_code: code, task_kind: 'readonly_consult', task_code: job?.task_code,
        content: input.content, citations: [], title: Array.from(view.detail.title).slice(0, 160).join('') });
      const [task] = await ctx.tx.select({ id: schema.a2aTasks.id }).from(schema.a2aTasks)
        .where(eq(schema.a2aTasks.code, receipt.a2a_task_code));
      if (!task) throw new Error('Question delivery missing');
      data.a2a_task_id = task.id;
    }
    questions.push(data);
  }
  if (input.action === 'question' && questions[0]) return { root: questions[0], recipients: [] };
  return { root: { content: input.content, assignment_id: job?.id, target_agent_id: relay?.id }, recipients: questions };
}

async function apply(ctx: SessionContext, view: View, input: Exclude<Action, Ask>): Promise<EventData> {
  const { detail } = view;
  switch (input.action) {
    case 'invite': {
      if (!detail.can_manage && !detail.can_transfer) unavailable();
      const target = person(ctx, input.target_agent_code);
      const [added] = await ctx.tx.insert(members).values({ collaboration_id: view.id, agent_id: target.id })
        .onConflictDoNothing().returning({ id: members.agent_id });
      if (!added) conflict('该分身已经加入本场协作');
      return { target_agent_id: target.id, content: '' };
    }
    case 'transfer': case 'accept_transfer': case 'decline_transfer': case 'cancel_transfer':
      return handoff(ctx, view, input);
    case 'offer': return offer(ctx, view, input);
    case 'accept': case 'decline': case 'report': case 'cancel_assignment': return respond(ctx, view, input);
    case 'note':
      return { content: input.content, assignment_id: input.assignment_code ? assignment(view, input.assignment_code).id : null };
    case 'answer': case 'resolve': case 'reopen': case 'escalate': {
      const question = detail.questions.find(q => q.event_code === input.event_code);
      const origin = view.history.find(e => e.event_code === input.event_code);
      if (!question || !origin?.target_agent_code) throw new DomainError('not_found', '本场问题不存在');
      const allowed = { answer: question.can_answer, resolve: question.can_resolve,
        reopen: question.can_reopen, escalate: question.can_escalate };
      if (!allowed[input.action]) unavailable('当前问题状态或身份不允许该操作');
      const recipient = input.action === 'answer' ? origin.actor_agent_code
        : input.action === 'escalate' ? detail.lead_agent_code
        : input.action === 'reopen' ? origin.target_agent_code : question.target_agent_code;
      return { content: input.content ?? '', parent_event_id: BigInt(origin.id),
        assignment_id: question.assignment_code ? assignment(view, question.assignment_code).id : null,
        target_agent_id: recipient ? await memberId(ctx, view, recipient) : null };
    }
    case 'decision': {
      if (!detail.can_manage) unavailable();
      const codes = [...new Set(input.assignment_codes)];
      for (const code of codes) {
        const job = assignment(view, code);
        if (job.issue || (job.state !== 'accepted' && job.state !== 'offered')) conflict('决定只能关联有效且未完成的分工');
      }
      return { content: input.content, affected_assignment_codes: codes };
    }
    case 'acknowledge': {
      const job = assignment(view, input.assignment_code);
      if (!ctx.directory.get(job.agent_code)?.is_mine) unavailable();
      const decision = view.history.find(e => e.event_code === input.event_code && e.kind === 'decision');
      if (!decision || !job.can_acknowledge || !job.pending_decision_codes.includes(input.event_code)) {
        conflict('请核对本项分工当前待确认的决定');
      }
      return { content: '', parent_event_id: BigInt(decision.id), assignment_id: job.id };
    }
    case 'close':
      if (!detail.can_manage) unavailable();
      if (!detail.can_close) conflict('请先处理未完成的分工、问题和移交');
      await ctx.tx.update(sessions).set({ status: 'closed', pending_lead_agent_id: null }).where(eq(sessions.id, view.id));
      return { content: input.content };
  }
}

async function update(ctx: SessionContext, input: Action) {
  const deliveries = await lockDeliveries(ctx, input);
  const view = await sessionByCode(ctx, input.collaboration_code, true);
  if (view.detail.status !== 'active') conflict('工作会话已经结束');
  if (input.lead_revision !== view.detail.lead_revision) conflict('负责人或移交状态已更新，请刷新后重试');
  if (!view.detail.can_write) unavailable('当前分身未加入本场协作');
  const result = input.action === 'question' || input.action === 'roundtable'
    ? await ask(ctx, view, input) : { root: await apply(ctx, view, input), recipients: [] };
  await cancelDeliveries(ctx, deliveries);
  await ctx.tx.update(sessions).set({ updated_at: new Date() }).where(eq(sessions.id, view.id));
  return { id: view.id, code: input.collaboration_code, data: result.root, recipients: result.recipients };
}

export async function writeSession(ctx: SessionContext, input: Start | Action) {
  if (!ctx.project.canWrite) unavailable();
  for (const value of Object.values(input)) if (typeof value === 'string') checkTextBudget(value);
  const key = (ctx.acting?.agent_code ?? 'web') + ':' + input.idempotency_key;
  const hash = createHash('sha256').update(JSON.stringify([ctx.project.code, input])).digest('hex');
  await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'collaboration:' + ctx.actor.code + ':' + key}, 0))`);
  const [prior] = await ctx.tx.select({ hash: events.request_hash, code: sessions.code }).from(events)
    .innerJoin(sessions, eq(sessions.id, events.collaboration_id))
    .where(and(eq(events.actor_principal_id, ctx.actor.id), eq(events.idempotency_key, key)));
  if (prior) {
    if (prior.hash !== hash) throw new DomainError('idempotency_conflict', '请求编号已用于其他会话操作');
    // A replay of start may follow later invitations or a handoff outside the initial roster.
    const current = input.action === 'start'
      ? await sessionContext(ctx.tx, ctx.actor, ctx.project.code, undefined, ctx.grant) : ctx;
    return (await sessionByCode(current, prior.code)).detail;
  }
  const { id, code, data, recipients } = input.action === 'start'
    ? { ...await start(ctx, input), recipients: [] } : await update(ctx, input);
  const eventCode = createPublicCode();
  const author = { collaboration_id: id, actor_principal_id: ctx.actor.id,
    actor_agent_id: ctx.acting ? BigInt(ctx.acting.id) : null, request_hash: hash };
  const [post] = await ctx.tx.insert(events).values({ ...data, ...author, code: eventCode,
    kind: input.action, idempotency_key: key }).returning({ id: events.id });
  if (!post) throw new Error('Session event missing');
  if (recipients.length) {
    await ctx.tx.insert(events).values(recipients.map(recipient => ({
      ...recipient, ...author, code: createPublicCode(), kind: 'question', parent_event_id: post.id,
      idempotency_key: 'roundtable:' + eventCode + ':' + recipient.target_agent_id,
    })));
  }
  await ctx.tx.insert(schema.auditEvents).values({ principal_id: ctx.actor.id, entity_type: 'agent_collaboration',
    entity_id: id, base_snapshot: 0, action: 'agent_collaboration.' + input.action,
    payload: JSON.stringify({ event_code: eventCode, agent_code: ctx.acting?.agent_code ?? null }) });
  return (await sessionByCode(ctx, code)).detail;
}

// Keep whole records together. A byte budget is necessary because a single translated answer can be
// larger than dozens of English notes. Clients append each returned collection separately.
function toolPage<T extends object>(value: T, collections: (keyof T)[], offset = 0) {
  const page = { ...value };
  for (const key of collections) page[key] = [] as T[keyof T];
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  let remaining = agentOutputBytes - size(page) - 128;
  let current = 0;
  for (const key of collections) {
    for (const record of value[key] as unknown[]) {
      if (current < offset) { current++; continue; }
      const bytes = size(record) + 1;
      if (bytes > remaining) {
        if (current === offset) throw new DomainError('agent_output_too_large', '单条记录超出读取上限，请在项目中查看');
        return { ...page, has_more: true, next_offset: current };
      }
      (page[key] as unknown[]).push(record);
      current++;
      remaining -= bytes;
    }
  }
  return { ...page, has_more: false, next_offset: null };
}

export async function runAgentCollaboration(db: Db, grant: RemoteMcpGrant, input: AgentCollaborationToolInput) {
  if (!grant.agentCode || (grant.credentialKind !== 'derived' && grant.credentialKind !== 'grant')
      || grant.backgroundExecutor || grant.managedScope?.read_only) unavailable('请使用交互式分身连接');
  const { command, projectCode } = AgentCollaborationToolInputSchema.parse(input);
  const project = projectCode ?? grant.projectCode;
  if (!project) throw new DomainError('validation_failed', '请指定协作项目');
  if ((grant.projectCode && grant.projectCode !== project) || (grant.managedScope && (
    grant.managedScope.project_code !== project || grant.managedScope.agent_code !== grant.agentCode))) unavailable();
  const read = command.action === 'list' || command.action === 'get' || command.action === 'options';
  const agentCode = grant.agentCode;
  return db.transaction(async tx => {
    const actor = await humanActor(tx, grant.principalCode);
    if (!read) {
      const action = command.action === 'start' ? { ...command, initiator_agent_code: agentCode } : command;
      return writeSession(await sessionContext(tx, actor, project, action, grant), action);
    }
    const ctx = await sessionContext(tx, actor, project, undefined, grant);
    switch (command.action) {
      case 'options': return toolPage(await sessionOptions(ctx), ['agents', 'tasks'], command.offset);
      case 'list': return toolPage(await sessionList(ctx, command.task_code), ['sessions'], command.offset);
      case 'get': return toolPage((await sessionByCode(ctx, command.collaboration_code)).detail,
        ['members', 'assignments', 'questions', 'events'], command.offset);
    }
  }, read ? { isolationLevel: 'repeatable read' } : undefined);
}
