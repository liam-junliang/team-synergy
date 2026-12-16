import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import {
  accessibleProjects, activeProjectScope, assertProjectAccess, listCurrentProjectMaterialCandidates, lockProjectByCode, lockProjectWriteRows, visibleProjectIds, type AccessDb,
} from '@team-synergy/application';
import {
  AGENT_ONLINE_HEARTBEAT_TTL_MS, type CollabMessageItem, type CollabThreadDetail, type CollabThreadFilters, type CollabThreadSummary,
  type CollabTopologyNode, type CollabTopologyEdge, type TaskAgentCollabSummary,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';

export type Actor = { id: bigint; code: string };
export type CollabProject = Awaited<ReturnType<typeof projectAccess>>;
export type Thread = {
  id: string; code: string; visibility: 'public' | 'private'; owner_principal_id: string; project_id: string | null;
  project_code: string | null; task_id: string | null; topic_id: string | null; base_snapshot: number | null;
  excerpt_published_thread_id: string | null; canWrite: boolean;
};

export async function rows<T>(db: AccessDb, query: SQL): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

export async function humanActor(db: AccessDb, code: string) {
  const [actor] = await db.select({ id: schema.users.id, code: schema.users.code }).from(schema.users)
    .where(and(eq(schema.users.code, code), eq(schema.users.status, 'active'), eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at)));
  if (!actor) throw new DomainError('unauthorized', '请使用有效的用户会话');
  return actor;
}

export async function projectAccess(db: AccessDb, actor: Actor, code: string, mode: 'read' | 'write') {
  await lockProjectByCode(db, code, mode === 'read');
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.code, code));
  if (!project) throw new DomainError('project_not_found', '项目不存在');
  if (mode === 'write') await lockProjectWriteRows(db, project.id, actor.id);
  const access = await assertProjectAccess(db, project.id, actor.id, mode);
  return { ...project, role: access.role, canWrite: access.role !== 'viewer' && project.status === 'active' };
}

export async function threadAccess(db: AccessDb, actor: Actor, code: string, lock = false): Promise<Thread> {
  const query = sql`select t.id, t.code, t.visibility, t.owner_principal_id, t.project_id, p.code as project_code,
    t.task_id, t.topic_id, t.base_snapshot, t.excerpt_published_thread_id, p.status as project_status
    from a2a_threads t left join projects p on p.id=t.project_id where t.code=${code}`;
  let [identity] = await rows<Thread & {project_status: string}>(db, query);
  if (!identity || (identity.visibility === 'private' && BigInt(identity.owner_principal_id) !== actor.id)) {
    throw new DomainError('not_found', '协作线程不存在');
  }
  if (lock) {
    const { project_id, project_code, visibility } = identity;
    if (project_code && project_id) {
      await lockProjectByCode(db, project_code);
      await lockProjectWriteRows(db, BigInt(project_id), actor.id);
    }
    [identity] = await rows<Thread & {project_status: string}>(db, sql`${query} for update of t`);
    if (!identity || identity.project_id !== project_id || identity.visibility !== visibility
      || (identity.visibility === 'private' && BigInt(identity.owner_principal_id) !== actor.id)) {
      throw new DomainError('not_found', '协作线程不存在');
    }
  }
  let canWrite = true;
  if (identity.visibility === 'public') {
    if (!identity.project_id || !identity.project_code) throw new DomainError('project_forbidden', '协作线程缺少项目归属');
    const access = await assertProjectAccess(db, BigInt(identity.project_id), actor.id);
    canWrite = access.role !== 'viewer' && identity.project_status === 'active';
  }
  return { ...identity, canWrite };
}

// This relation includes recipients who have yet to reply and agents that contributed without a delegation.
const participatingAgents = sql`select requester_agent_id as id from a2a_tasks where thread_id=t.id
  union select target_agent_id from a2a_tasks where thread_id=t.id
  union select sender_agent_id from a2a_messages where thread_id=t.id`;

async function summaries(db: AccessDb, conditions: SQL[]) {
  return rows<CollabThreadSummary>(db, sql`select t.code as thread_code, t.a2a_context_id, t.visibility, p.code as project_code,
    k.code as task_code, topic.code as topic_code, t.title, t.status, owner.code as owner_user_code,
    array(select a.handle from registered_agents a where a.id in (${participatingAgents}) order by a.handle) as participants,
    coalesce((select left(m.content, 160) from a2a_messages m where m.thread_id=t.id order by m.created_at desc, m.id desc limit 1), '') as last_message_preview,
    (select count(*)::int from a2a_messages m where m.thread_id=t.id) as message_count,
    (select count(*)::int from a2a_tasks d where d.thread_id=t.id and d.gate_status='pending') as pending_gate_count,
    t.same_principal_self_check, excerpt.code as excerpt_published_thread_code, t.adopted_targets_json as adopted_targets,
    t.base_snapshot, to_jsonb(t.updated_at) as updated_at, to_jsonb(t.created_at) as created_at
    from a2a_threads t join users owner on owner.id=t.owner_principal_id
    left join projects p on p.id=t.project_id left join tasks k on k.id=t.task_id and exists(
      select 1 from features f where f.id=k.feature_id and f.project_id=p.id)
    left join requirement_topics topic on topic.id=t.topic_id and topic.project_id=p.id
    left join a2a_threads excerpt on excerpt.id=t.excerpt_published_thread_id and excerpt.visibility='public'
    where ${sql.join(conditions, sql` and `)} order by t.updated_at desc, t.id desc`);
}

function publicThreads(projects: bigint[]) {
  return projects.length ? sql`(t.visibility='public' and t.project_id in (${sql.join(projects.map(id => sql`${id}`), sql`,`)}))` : sql`false`;
}

// Ownership permits refusal without authorizing delivery. Approval is checked again under the thread lock.
function pendingGateFor(actor: Actor) {
  return sql`(d.target_principal_id=${actor.id} and d.gate_status='pending' and d.a2a_state in ('submitted','working','input-required'))`;
}

// Correlate both participants with this task (d) and this project for the preview and the locked decision.
export function gateParticipantsEligible(db: AccessDb, project: string | null) {
  const access = (mode: 'read' | 'write') => {
    const eligible = accessibleProjects(db, sql`${schema.users.id}=party.principal_id`, mode);
    return sql`exists(select 1 from ${eligible} where ${eligible.projectId}=${project})`;
  };
  const shared = project ? sql`and exists(select 1 from project_agent_bindings b
    where b.project_id=${project} and b.agent_id=a.id and b.enabled)` : sql``;
  const permitted = project ? sql`and exists(select 1 from projects where id=${project} and status='active')
    and case when d.task_kind='write_delegation' then ${access('write')} else ${access('read')} end` : sql``;
  return sql`not exists(
    select 1 from (values (d.target_principal_id, d.target_agent_id), (d.requester_principal_id, d.requester_agent_id))
      party(principal_id, agent_id)
    where not exists(select 1 from users account where account.id=party.principal_id and account.status='active'
      and account.deleted_at is null and not account.pending_deletion and not account.must_change_password
      and (party.agent_id is null or exists(select 1 from registered_agents a where a.id=party.agent_id
        and a.principal_id=party.principal_id and a.revoked_at is null ${shared}))
      ${permitted}))`;
}

function pendingFor(actor: Actor, canRule: SQL) {
  return sql`(exists(select 1 from a2a_tasks d where d.thread_id=t.id and ${pendingGateFor(actor)})
    or (t.status='awaiting_ruling' and t.owner_principal_id=${actor.id} and ${canRule}))`;
}

async function visibleThreads(db: AccessDb, actor: Actor, project: CollabProject | undefined, pending: boolean) {
  if (project) {
    const visible = publicThreads([project.id]);
    return pending ? sql`${visible} and ${pendingFor(actor, sql`${project.canWrite}`)}` : visible;
  }
  const privateAccess = sql`(t.visibility='private' and t.owner_principal_id=${actor.id})`;
  const accessible = (ids: bigint[]) => sql`(${privateAccess} or ${publicThreads(ids)})`;
  if (!pending) return accessible(await visibleProjectIds(db, actor.id));
  const { visible, writable } = await activeProjectScope(db, actor.id);
  return sql`${accessible(visible)} and ${pendingFor(actor, accessible(writable))}`;
}

export async function pendingThreadCount(db: AccessDb, actor: Actor, project?: CollabProject) {
  const visible = await visibleThreads(db, actor, project, true);
  const [result] = await rows<{ thread_count: number }>(db, sql`
    select count(*)::int as thread_count from a2a_threads t where ${visible}`);
  return result;
}

export async function listThreads(db: AccessDb, actor: Actor, filter: CollabThreadFilters) {
  const project = filter.project ? await projectAccess(db, actor, filter.project, 'read') : undefined;
  const conditions = [await visibleThreads(db, actor, project, filter.scope === 'pending')];
  if (filter.task) conditions.push(sql`k.code=${filter.task}`);
  if (filter.scope === 'private' || filter.scope === 'public') conditions.push(sql`t.visibility=${filter.scope}`);
  if (filter.q) conditions.push(sql`(strpos(lower(t.title), lower(${filter.q}))>0 or t.code=${filter.q} or
    exists(select 1 from a2a_messages m where m.thread_id=t.id and strpos(lower(m.content), lower(${filter.q}))>0))`);
  return summaries(db, conditions);
}

export async function threadDetail(db: AccessDb, actor: Actor, thread: Thread): Promise<CollabThreadDetail> {
  const [summary] = await summaries(db, [sql`t.id=${thread.id}`]);
  if (!summary) throw new DomainError('not_found', '协作线程不存在');
  const messages = await rows<CollabMessageItem>(db, sql`select m.code as message_code, m.kind, u.code as sender_user_code,
    coalesce(sender.display_name, u.display_name, 'Team Synergy') as sender_display_name, sender.code as sender_agent_code,
    sender.handle as sender_agent_handle, coalesce(m.sender_harness_kind, sender.harness_kind) as sender_harness_kind, m.sender_profile, m.content,
    m.artifact_title, m.artifact_code, m.citations_json as citations, m.protocol_meta, m.base_snapshot, to_jsonb(m.created_at) as created_at,
    case when d.id is not null then jsonb_build_object('a2a_task_code', d.code, 'target_agent_code', target.code,
      'target_agent_handle', target.handle, 'target_owner_user_code', recipient.code, 'task_kind', d.task_kind, 'gate_status', d.gate_status,
      'gate_note', d.gate_note, 'gate_decided_at', d.gate_decided_at, 'can_viewer_reject_gate', ${pendingGateFor(actor)},
      'can_viewer_decide_gate', case when ${pendingGateFor(actor)} then ${gateParticipantsEligible(db, thread.project_id)} else false end) end as delegation
    from a2a_messages m left join registered_agents sender on sender.id=m.sender_agent_id left join users u on u.id=m.sender_principal_id
    left join a2a_tasks d on d.id=m.a2a_task_id and d.thread_id=m.thread_id and m.id=(
      select first.id from a2a_messages first where first.a2a_task_id=d.id and first.kind='agent_message' order by first.id limit 1)
    left join registered_agents target on target.id=d.target_agent_id left join users recipient on recipient.id=d.target_principal_id
    where m.thread_id=${thread.id} order by m.created_at, m.id`);
  const citations = [...new Set(messages.flatMap(m => m.citations.map(c => c.source_citation)))];
  if (citations.length) {
    const sources = thread.project_id ? await listCurrentProjectMaterialCandidates(db, { projectId: BigInt(thread.project_id), revisionCodes: citations }) : [];
    const current = new Set(sources.map(item => item.sourceCitation));
    for (const message of messages) message.citations = message.citations.filter(item => current.has(item.source_citation));
  }
  const nodes = await rows<CollabTopologyNode>(db, sql`select a.code as agent_code, a.handle, a.display_name, u.code as owner_user_code,
    case when a.principal_id=${actor.id} then a.portrait end as portrait,
    u.display_name as owner_display_name, coalesce(a.revoked_at is null and a.last_heartbeat_at >= now() -
    (${AGENT_ONLINE_HEARTBEAT_TTL_MS} * interval '1 millisecond'), false) as online, a.default_profile as profile
    from a2a_threads t join registered_agents a on a.id in (${participatingAgents}) join users u on u.id=a.principal_id
    where t.id=${thread.id} order by a.handle`);
  const edges = await rows<CollabTopologyEdge>(db, sql`select d.code as id, a.code as from_agent_code, b.code as to_agent_code,
    d.task_kind as label, d.gate_status from a2a_tasks d join registered_agents a on a.id=d.requester_agent_id
    join registered_agents b on b.id=d.target_agent_id where d.thread_id=${thread.id} order by d.id`);
  const [task] = thread.task_id ? await rows<NonNullable<CollabThreadDetail['linked_task']>>(db, sql`select k.code as task_code, k.title, k.status
    from tasks k join features f on f.id=k.feature_id where k.id=${thread.task_id} and f.project_id=${thread.project_id}`) : [];
  const requirements = task ? await rows<CollabThreadDetail['linked_requirements'][number]>(db, sql`select r.code as requirement_code, r.title
    from tasks k join requirements r on r.id=k.requirement_id or exists(select 1 from task_requirements l where l.task_id=k.id and l.requirement_id=r.id)
    where k.id=${thread.task_id} order by (r.id=k.requirement_id) desc nulls last, r.id`) : [];
  const [session] = thread.visibility === 'public' && thread.project_id ? await rows<{ collaboration_code: string }>(db, sql`
    select s.code collaboration_code from a2a_tasks d join agent_collaboration_events e on e.a2a_task_id=d.id
    join agent_collaborations s on s.id=e.collaboration_id
    where d.thread_id=${thread.id} and s.project_id=${thread.project_id} limit 1`) : [];
  return { ...summary, ...session, messages, topology: { nodes, edges }, linked_task: task ?? null, linked_requirements: requirements,
    can_viewer_ruling: thread.canWrite, can_viewer_publish_excerpt: thread.visibility === 'private' && thread.excerpt_published_thread_id === null,
    can_viewer_adopt: thread.visibility === 'public' && thread.canWrite,
    can_viewer_propose_experience: thread.visibility === 'public' && thread.canWrite && process.env.TSP_MEMORY_ENABLED === '1' };
}

export async function taskCollabSummary(db: AccessDb, actor: Actor, code: string): Promise<TaskAgentCollabSummary> {
  const [task] = await rows<{ id: string; project_id: string }>(db, sql`select k.id, f.project_id from tasks k join features f on f.id=k.feature_id where k.code=${code}`);
  if (!task) throw new DomainError('task_not_found', '任务不存在');
  await assertProjectAccess(db, BigInt(task.project_id), actor.id);
  const threads = await summaries(db, [sql`t.visibility='public' and t.project_id=${task.project_id} and t.task_id=${task.id}`]);
  return { task_code: code, public_thread_count: threads.length, message_count: threads.reduce((n,t) => n+t.message_count, 0),
    pending_action_count: threads.reduce((n,t) => n+t.pending_gate_count+Number(t.status === 'awaiting_ruling'), 0),
    latest_thread_code: threads[0]?.thread_code ?? null, participants: [...new Set(threads.flatMap(t => t.participants))] };
}
