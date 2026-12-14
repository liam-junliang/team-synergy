import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { projectRosterIds } from '@team-synergy/application';
import type { WorkEvent, WorkEventInput, WorkThread, WorkThreadDetail } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentOwner, agentProjectAccess, ownedAgent, type AgentTx } from './agent-identity.js';

const { registeredAgents: agents, users, projectAgentBindings: bindings, projects,
  agentWorkThreads: topics, agentWorkEvents: events, agentWorkCheckpoints: checkpoints } = schema;

export type WorkActor = { principalCode: string; agentCode: string };
export type WorkScope = { project?: string; scope?: 'personal'; cursor?: string; limit?: number };
type RecordInput = Required<Omit<WorkEventInput, 'project_code' | 'occurred_at'>> & Pick<WorkEventInput, 'project_code' | 'occurred_at'>;
const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const workNotFound = () => new DomainError('agent_work_not_found', '找不到可访问的工作记录。');
const badCursor = () => new DomainError('invalid_request', '工作记录已变更，请重新加载。');
export const substantiveWork = sql`${events.details_json}->>'activity_only' IS DISTINCT FROM 'true'`;

export async function workIdentity(tx: AgentTx, actor: WorkActor, projectCode?: string) {
  const owner = await agentOwner(tx, actor.principalCode);
  const agent = await ownedAgent(tx, owner.id, actor.agentCode);
  if (!agent) throw workNotFound();
  const project = projectCode ? (await agentProjectAccess(tx, { ...actor, projectCode: null, allowTaskWrite: false }, projectCode)).project : null;
  return { owner, agent, project };
}

/** The same live eligibility predicate gates listing, resume, forgetting and both sides of an idle claim. */
export function workRows(tx: AgentTx, filter: SQL | undefined) {
  const latest = tx.select({ summary: events.summary, host: events.host, snapshot: events.project_snapshot })
    .from(events).where(eq(events.thread_id, topics.id)).orderBy(desc(events.occurred_at), desc(events.sequence)).limit(1).as('latest_work');
  const lastNote = tx.select({ summary: events.summary, snapshot: events.project_snapshot }).from(events)
    .where(and(eq(events.thread_id, topics.id), substantiveWork))
    .orderBy(desc(events.occurred_at), desc(events.sequence)).limit(1).as('latest_note');
  return tx.select({
    topic: topics, checkpoint: checkpoints, modelEnabled: agents.sleep_model_enabled,
    projectCode: projects.code, currentSnapshot: projects.current_snapshot,
    summary: sql<string>`coalesce(${lastNote.summary}, ${latest.summary})`, host: latest.host,
    latestSnapshot: sql<number | null>`coalesce(${lastNote.snapshot}, ${latest.snapshot})`,
  }).from(topics)
    .innerJoin(agents, and(eq(agents.id, topics.agent_id), eq(agents.principal_id, topics.principal_id)))
    .innerJoin(users, eq(users.id, topics.principal_id))
    .leftJoin(projects, eq(projects.id, topics.project_id))
    .leftJoin(bindings, and(eq(bindings.agent_id, topics.agent_id), eq(bindings.project_id, topics.project_id)))
    .innerJoinLateral(latest, sql`true`)
    .leftJoinLateral(lastNote, sql`true`)
    .leftJoin(checkpoints, and(eq(checkpoints.thread_id, topics.id), eq(checkpoints.event_count, topics.checkpoint_count)))
    .where(and(filter, isNotNull(topics.thread_key), isNull(agents.revoked_at), eq(users.status, 'active'), isNull(users.deleted_at),
      eq(users.pending_deletion, false), eq(users.must_change_password, false),
      or(isNull(topics.project_id), and(eq(projects.status, 'active'), eq(bindings.enabled, true),
        sql`${topics.principal_id} IN (${projectRosterIds})`))));
}

export type WorkRow = Awaited<ReturnType<typeof workRows>>[number];

export function threadView(row: WorkRow): WorkThread {
  const { topic, checkpoint } = row;
  if (topic.thread_key === null) throw workNotFound();
  return {
    thread_code: topic.code, thread_key: topic.thread_key, title: topic.title, project_code: row.projectCode,
    status: topic.status, last_event_at: topic.last_event_at.toISOString(), event_count: topic.event_count,
    summary: row.summary, host: row.host, sleep_pending: topic.event_count > topic.checkpoint_count,
    checkpoint: checkpoint ? { ...checkpoint.checkpoint_json, event_count: checkpoint.event_count,
      created_at: checkpoint.created_at.toISOString() } : null,
  };
}

function eventView(row: typeof events.$inferSelect): WorkEvent {
  return { event_code: row.code, event_key: row.event_key, kind: row.kind, host: row.host,
    occurred_at: row.occurred_at.toISOString(), summary: row.summary, ...row.details_json };
}

function topicScope(agentId: bigint, scope: WorkScope) {
  return and(eq(topics.agent_id, agentId), scope.scope === 'personal' ? isNull(topics.project_id) : undefined,
    scope.project ? eq(projects.code, scope.project) : undefined);
}

function onDay(day: string, timezone: string) {
  // PostgreSQL resolves each local midnight separately, so DST days need not be 24 hours long.
  const localToday = sql`(current_timestamp AT TIME ZONE ${timezone})::date`;
  const date = day === 'today' ? localToday : day === 'yesterday' ? sql`(${localToday} - 1)` : sql`${day}::date`;
  return sql`EXISTS (SELECT 1 FROM ${events} WHERE ${events.thread_id} = ${topics.id}
    AND ${events.occurred_at} >= (${date}::timestamp AT TIME ZONE ${timezone})
    AND ${events.occurred_at} < ((${date} + 1)::timestamp AT TIME ZONE ${timezone}))`;
}

export function listWork(db: Db, actor: WorkActor, scope: WorkScope & { day?: string; timezone: string }) {
  return db.transaction(async tx => {
    const { agent } = await workIdentity(tx, actor, scope.project);
    const filter = and(topicScope(agent.id, scope), scope.day ? onDay(scope.day, scope.timezone) : undefined);
    const limit = scope.limit ?? 40;
    const done = sql`(${topics.status} = 'done')`;
    let cursor: SQL | undefined;
    if (scope.cursor) {
      const [row] = await workRows(tx, and(filter, eq(topics.code, scope.cursor))).limit(1);
      if (!row) throw badCursor();
      const { topic } = row;
      const earlier = or(lt(topics.last_event_at, topic.last_event_at), and(eq(topics.last_event_at, topic.last_event_at), lt(topics.id, topic.id)));
      cursor = scope.day ? or(sql`${done} > ${topic.status === 'done'}`, and(sql`${done} = ${topic.status === 'done'}`, earlier)) : earlier;
    }
    const rows = await workRows(tx, and(filter, cursor))
      .orderBy(...(scope.day ? [asc(done)] : []), desc(topics.last_event_at), desc(topics.id)).limit(limit + 1);
    return { threads: rows.slice(0, limit).map(threadView), has_more: rows.length > limit };
  });
}

// Compare only explicit links and complete Git object IDs in settled snapshots.
// No link survives a permission change, pending update or deletion.
async function relatedWork(tx: AgentTx, row: WorkRow) {
  const related: NonNullable<WorkThreadDetail['related']> = [];
  const { topic, checkpoint } = row;
  if (!checkpoint || topic.project_id === null || topic.event_count !== topic.checkpoint_count) return related;
  const key = topic.thread_key && /^link:[\p{L}\d][\p{L}\d._/-]{7,154}$/u.test(topic.thread_key) ? topic.thread_key : null;
  const git = new Set(checkpoint.checkpoint_json.artifacts
    .filter(ref => /^git:(?!0+$)(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/u.test(ref)).map(ref => ref.toLowerCase()));
  if (!key && !git.size) return related;
  const candidates = await workRows(tx, and(eq(topics.agent_id, topic.agent_id), ne(topics.project_id, topic.project_id),
    eq(topics.event_count, topics.checkpoint_count), isNotNull(checkpoints.id)))
    .orderBy(desc(topics.last_event_at), desc(topics.id)).limit(32);
  for (const candidate of candidates) {
    const sharedKey = key && candidate.topic.thread_key === key;
    if (!sharedKey && !candidate.checkpoint?.checkpoint_json.artifacts.some(ref => git.has(ref.toLowerCase()))) continue;
    related.push({ thread_code: candidate.topic.code, title: candidate.topic.title, project_code: candidate.projectCode,
      reason: sharedKey ? 'thread_key' : 'git' });
    if (related.length === 4) break;
  }
  return related;
}

export function readWork(db: Db, actor: WorkActor, code: string, scope: WorkScope): Promise<WorkThreadDetail> {
  return db.transaction(async tx => {
    const { agent } = await workIdentity(tx, actor, scope.project);
    const [row] = await workRows(tx, and(topicScope(agent.id, scope), eq(topics.code, code))).limit(1);
    if (!row) throw workNotFound();
    const limit = scope.limit ?? 40;
    const within = and(eq(events.thread_id, row.topic.id), sql`${events.sequence} <= ${row.topic.event_count}`);
    let cursor: SQL | undefined;
    if (scope.cursor) {
      const [anchor] = await tx.select().from(events).where(and(within, eq(events.code, scope.cursor))).limit(1);
      if (!anchor) throw badCursor();
      cursor = or(lt(events.occurred_at, anchor.occurred_at), and(eq(events.occurred_at, anchor.occurred_at), lt(events.sequence, anchor.sequence)));
    }
    const rows = await tx.select().from(events).where(and(within, cursor))
      .orderBy(desc(events.occurred_at), desc(events.sequence)).limit(limit + 1);
    const saved = row.checkpoint?.project_snapshot ?? row.latestSnapshot;
    return {
      thread: threadView(row), events: rows.slice(0, limit).map(eventView), has_more: rows.length > limit,
      ...(!scope.project && !scope.scope && row.projectCode ? { related: await relatedWork(tx, row) } : {}),
      changes: { project_changed: saved !== row.currentSnapshot, checkpoint_snapshot: saved,
        current_snapshot: row.currentSnapshot, new_events: row.topic.event_count - row.topic.checkpoint_count },
    };
  }, { isolationLevel: 'repeatable read' });
}

export function appendWork(db: Db, actor: WorkActor, input: RecordInput) {
  return db.transaction(async tx => {
    const { owner, agent, project } = await workIdentity(tx, actor, input.project_code);
    const projectId = project?.id ?? null;
    const digest = hash([agent.code, input.project_code, input.thread_key]);
    const at = input.occurred_at ? new Date(input.occurred_at) : new Date();
    await tx.insert(topics).values({ principal_id: owner.id, agent_id: agent.id, project_id: projectId,
      key_hash: digest, thread_key: input.thread_key, title: input.title, last_event_at: at }).onConflictDoNothing();
    // Serialize a single topic only. A delayed event must not roll back the current work state.
    const [thread] = await tx.select().from(topics).where(and(eq(topics.agent_id, agent.id), eq(topics.key_hash, digest),
      projectId === null ? isNull(topics.project_id) : eq(topics.project_id, projectId))).for('update');
    if (!thread) throw workNotFound();
    if (thread.thread_key === null) throw new DomainError('agent_work_forgotten', '已遗忘该主题，请使用新的工作主题。');
    const fingerprint = hash(input);
    const [prior] = await tx.select().from(events).where(and(eq(events.thread_id, thread.id), eq(events.event_key, input.event_key))).limit(1);
    if (prior && prior.payload_hash !== fingerprint) throw new DomainError('agent_work_event_conflict', '该事件已记录不同内容。');
    let event = prior;
    if (!prior) {
      const latest = at >= thread.last_event_at;
      // An automatic Stop received first must not mask an earlier, substantive update still in transit.
      const [newerNote] = !latest && !input.activity_only ? await tx.select({ id: events.id }).from(events)
        .where(and(eq(events.thread_id, thread.id), substantiveWork, gt(events.occurred_at, at))).limit(1) : [];
      const updatesIntent = !input.activity_only && !newerNote;
      if (updatesIntent && thread.status === 'done' && input.kind !== 'reopen') {
        throw new DomainError('agent_work_completed', '该主题已完成，请先重新开启。');
      }
      const status = input.kind === 'complete' ? 'done' : input.kind === 'pause' ? 'paused' : 'active';
      const { completed, pending, artifacts, next_step, activity_only } = input;
      [event] = await tx.insert(events).values({
        thread_id: thread.id, sequence: thread.event_count + 1, event_key: input.event_key, payload_hash: fingerprint,
        occurred_at: at, kind: input.kind, host: input.host, summary: input.summary,
        details_json: { completed, pending, artifacts, next_step, activity_only }, project_snapshot: project?.current_snapshot ?? null,
      }).returning();
      await tx.update(topics).set({ event_count: thread.event_count + 1, last_received_at: sql`clock_timestamp()`,
        ...(latest ? { last_event_at: at } : {}),
        ...(updatesIntent ? { title: input.title, status } : {}) }).where(eq(topics.id, thread.id));
    }
    const [row] = await workRows(tx, eq(topics.id, thread.id)).limit(1);
    if (!row || !event) throw workNotFound();
    return { thread: threadView(row), event: eventView(event), duplicate: !!prior };
  });
}

export function forgetWork(db: Db, actor: WorkActor, code: string) {
  return db.transaction(async tx => {
    const { agent } = await workIdentity(tx, actor);
    const [row] = await workRows(tx, and(eq(topics.agent_id, agent.id), eq(topics.code, code))).for('update', { of: topics });
    if (!row) throw workNotFound();
    await tx.delete(checkpoints).where(eq(checkpoints.thread_id, row.topic.id));
    await tx.delete(events).where(eq(events.thread_id, row.topic.id));
    // Retain only the scoped key digest so an offline hook cannot restore forgotten material.
    await tx.update(topics).set({ thread_key: null, title: '', status: 'done', event_count: 0, checkpoint_count: 0,
      sleep_token: null, lease_until: null, last_event_at: new Date(), last_received_at: new Date() }).where(eq(topics.id, row.topic.id));
    return { forgotten: true };
  });
}
