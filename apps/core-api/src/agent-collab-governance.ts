import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { createMemoryExperienceUseCases, type AccessDb } from '@team-synergy/application';
import type {
  AdoptThreadConclusionInput, CreateThreadRulingInput, PublishPrivateExcerptInput, ResolveDelegationGateInput,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';
import { refreshThreadStatus } from './a2a-messaging.js';
import { assertCollabCitations } from './agent-collab-citations.js';
import { gateParticipantsEligible, projectAccess, rows, threadAccess, threadDetail, type Actor, type Thread } from './agent-collab-read.js';

async function audit(db: AccessDb, actor: Actor, thread: Thread, action: string, payload: Record<string, unknown> = {}) {
  // The global audit export is visible to system administrators. Private text belongs only on the protected timeline.
  const [receipt] = await db.insert(schema.auditEvents).values({ principal_id: actor.id, entity_type: 'a2a_thread',
    entity_id: BigInt(thread.id), base_snapshot: thread.base_snapshot ?? 0, action, payload: JSON.stringify(payload) })
    .returning({ code: schema.auditEvents.code });
  if (!receipt) throw new Error('Collaboration audit was not recorded');
  return receipt.code;
}

function requireWrite(thread: Thread) {
  if (!thread.canWrite) throw new DomainError('project_forbidden', '当前项目权限不足');
}

type RoutingTask = {
  id: string; thread_code: string; target_principal_id: string; target_agent_id: string; requester_agent_id: string | null;
};

async function checkApproval(db: AccessDb, task: RoutingTask, thread: Thread) {
  const participants = [task.target_agent_id, ...(task.requester_agent_id ? [task.requester_agent_id] : [])];
  const project = thread.project_id;
  await rows(db, sql`select a.id from registered_agents a join users u on u.id=a.principal_id
    where a.id in (${sql.join(participants.map(id => sql`${id}`), sql`,`)}) for share of a,u`);
  if (project) {
    const [active] = await rows(db, sql`select id from projects where id=${project} and status='active'`);
    if (!active) throw new DomainError('project_archived', '项目已归档，不能放行委派');
  }
  const [eligible] = await rows(db, sql`select d.id from a2a_tasks d where d.id=${task.id} and ${gateParticipantsEligible(db, project)}`);
  if (!eligible) throw new DomainError('project_forbidden', '参与委派的 Agent 当前不可用');
}

export async function decideGate(db: AccessDb, actor: Actor, messageCode: string, input: ResolveDelegationGateInput) {
  const [task] = await rows<RoutingTask>(db, sql`select d.id, t.code as thread_code, d.target_principal_id,
    d.target_agent_id, d.requester_agent_id from a2a_messages m join a2a_tasks d on d.id=m.a2a_task_id and d.thread_id=m.thread_id
    join a2a_threads t on t.id=d.thread_id where m.code=${messageCode} and m.kind='agent_message' and
    m.id=(select min(first.id) from a2a_messages first where first.a2a_task_id=d.id and first.kind='agent_message')`);
  if (!task) throw new DomainError('not_found', '委派消息不存在');
  const thread = await threadAccess(db, actor, task.thread_code, true);
  if (BigInt(task.target_principal_id) !== actor.id) throw new DomainError('forbidden', '只有目标 Agent 的归属用户可以审批');
  const approved = input.decision === 'approve';
  if (approved) await checkApproval(db, task, thread);
  const status = approved ? 'approved' : 'rejected';
  const changed = await rows(db, sql`update a2a_tasks set gate_status=${status}, gate_note=${input.note ?? null}, gate_decided_by=${actor.id},
    gate_decided_at=now(), a2a_state=${approved ? 'submitted' : 'rejected'}, unread_by_target=${approved}, updated_at=now()
    where id=${task.id} and gate_status='pending' and a2a_state in ('submitted','working','input-required') returning id`);
  if (!changed.length) throw new DomainError('conflict', '此委派已处理或已结束');
  await db.insert(schema.a2aMessages).values({ thread_id: BigInt(thread.id), a2a_task_id: BigInt(task.id), kind: 'system_event',
    content: approved ? '平台已批准并放行委派。' : '平台已拒绝委派。', protocol_meta: 'gate.' + status, base_snapshot: thread.base_snapshot });
  await refreshThreadStatus(db, BigInt(thread.id));
  await audit(db, actor, thread, 'a2a.gate.' + status);
  return threadDetail(db, actor, thread);
}

export async function addRuling(db: AccessDb, actor: Actor, code: string, input: CreateThreadRulingInput) {
  const thread = await threadAccess(db, actor, code, true);
  requireWrite(thread);
  await db.insert(schema.a2aMessages).values({ thread_id: BigInt(thread.id), kind: input.kind === 'ruling' ? 'human_ruling' : 'human_note',
    sender_principal_id: actor.id, content: input.content, base_snapshot: thread.base_snapshot });
  await db.execute(sql`update a2a_tasks set unread_by_target=true, updated_at=now(),
    a2a_state=case when a2a_state='input-required' and ${input.kind}='ruling' then 'submitted' else a2a_state end
    where thread_id=${thread.id}
    and gate_status in ('approved','not_required') and a2a_state in ('submitted','working','input-required')`);
  await refreshThreadStatus(db, BigInt(thread.id));
  await audit(db, actor, thread, 'a2a.' + input.kind);
  return threadDetail(db, actor, thread);
}

async function targetTask(db: AccessDb, projectId: string, target: { code: string } | { id: string }) {
  // Share the feature before the task, in the same order as closing a task. Recheck after each wait.
  const match = 'code' in target ? sql`k.code=${target.code}` : sql`k.id=${target.id}`;
  const [feature] = await rows<{ id: string }>(db, sql`select f.id from features f join tasks k on k.feature_id=f.id
    where ${match} and f.project_id=${projectId} for share of f`);
  if (!feature) throw new DomainError('task_not_found', '项目内未找到此任务');
  const [task] = await rows<{ id: string }>(db, sql`select k.id from tasks k
    where ${match} and k.feature_id=${feature.id} for share`);
  if (!task) throw new DomainError('task_not_found', '项目内未找到此任务');
  return task;
}

async function targetTopic(db: AccessDb, projectId: string, code: string) {
  const [topic] = await rows<{ id: string; code: string; status: string }>(db, sql`select id,code,status from requirement_topics
    where code=${code} and project_id=${projectId} for update`);
  if (!topic) throw new DomainError('requirement_topic_not_found', '项目内未找到此议题');
  if (topic.status === 'archived') throw new DomainError('conflict', '议题已归档');
  return topic;
}

export async function publishExcerpt(db: AccessDb, actor: Actor, code: string, input: PublishPrivateExcerptInput) {
  const source = await threadAccess(db, actor, code, true);
  if (source.visibility !== 'private') throw new DomainError('validation_failed', '只能从本人私有会话发布摘录');
  if (source.excerpt_published_thread_id) throw new DomainError('conflict', '此会话已发布摘录');
  const project = await projectAccess(db, actor, input.project_code, 'write');
  const task = input.task_code && await targetTask(db, String(project.id), { code: input.task_code });
  const topic = input.topic_code && await targetTopic(db, String(project.id), input.topic_code);
  await assertCollabCitations(db, input.project_code, actor.code, input.citations);
  const [published] = await db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'public',
    owner_principal_id: actor.id, project_id: project.id, task_id: task ? BigInt(task.id) : null, topic_id: topic ? BigInt(topic.id) : null,
    title: input.title ?? '协作摘录', source_private_thread_id: BigInt(source.id), base_snapshot: project.current_snapshot })
    .returning({ id: schema.a2aThreads.id, code: schema.a2aThreads.code });
  if (!published) throw new Error('Public excerpt was not created');
  await db.insert(schema.a2aMessages).values({ thread_id: published.id, kind: 'human_note', sender_principal_id: actor.id,
    content: input.summary_markdown, citations_json: input.citations, protocol_meta: 'excerpt.published', base_snapshot: project.current_snapshot });
  await db.update(schema.a2aThreads).set({ excerpt_published_thread_id: published.id, updated_at: new Date() })
    .where(eq(schema.a2aThreads.id, BigInt(source.id)));
  await audit(db, actor, source, 'a2a.excerpt.published');
  return threadDetail(db, actor, await threadAccess(db, actor, published.code));
}

// threadAccess holds the project and thread locks until both the evidence and the receipt commit.
async function saveProjectExperience(db: AccessDb, principalCode: string, projectCode: string, threadCode: string,
  { appendTo, ...draft }: NonNullable<AdoptThreadConclusionInput['experience']>) {
  const experiences = createMemoryExperienceUseCases(db);
  const location = { principalCode, projectCode, scope: 'project' as const };
  const eventId = 'a2a.adopt:' + threadCode;
  const unavailable = () => new DomainError('memory_experience_unavailable', '经验不可用');
  const changed = () => new DomainError('memory_experience_revision_conflict', '经验已变化，请重新核对当前修订');
  if (appendTo) {
    const current = await experiences.read({ ...location, experience: appendTo.experience });
    if (!current || current.experience !== appendTo.experience) throw unavailable();
    if (current.revision !== appendTo.expectedRevision || !experiences.sameClaim(current, draft)) throw changed();
  }
  const saved = appendTo
    ? await experiences.record({ ...location, eventId, ...appendTo, outcome: 'support', evidence: draft.evidence, observation: draft.observation })
    : await experiences.propose({ ...location, eventId, ...draft });
  // A non-audit write redacts evidence under the same visibility rule as reading by root code.
  if (!saved.evidence.length) throw unavailable();
  if (!experiences.sameClaim(saved, draft)) throw changed();
  const retained = draft.evidence.every(item => saved.evidence.some(row => row.kind === item.kind &&
    row.source === item.source && row.quote === item.quote && row.outcome !== 'contradict'));
  if (!retained) {
    // A single source cannot retain two different quotes as separate support. A newly
    // inserted root would roll back here, so it must never be offered as an append target.
    if (appendTo || draft.evidence.some(item => draft.evidence.some(other =>
      item.kind === other.kind && item.source === other.source && item.quote !== other.quote))) {
      throw new DomainError('memory_experience_evidence_invalid', '未能保留全部证据，请核对每个来源的原文引用');
    }
    throw new DomainError('memory_experience_duplicate', '已有相同条件与建议的经验，请先核对再追加证据', { experience: saved.experience });
  }
  return saved.experience;
}

export async function adoptConclusion(db: AccessDb, actor: Actor, code: string, input: AdoptThreadConclusionInput) {
  const thread = await threadAccess(db, actor, code, true);
  if (thread.visibility !== 'public' || !thread.project_id || !thread.project_code) throw new DomainError('forbidden', '请先摘录发布到项目再采纳结论');
  requireWrite(thread);
  const target = input.task_code ? { code: input.task_code }
    : input.target === 'evidence' && thread.task_id ? { id: thread.task_id } : undefined;
  const task = target && await targetTask(db, thread.project_id, target);
  if (input.target === 'evidence' && !task) throw new DomainError('validation_failed', '请指定任务以存放证据');
  const topic = input.topic_code ? await targetTopic(db, thread.project_id, input.topic_code) : undefined;
  const proposalTopic = topic?.id ?? thread.topic_id;
  if (input.target === 'proposal' && !proposalTopic) {
    throw new DomainError('validation_failed', '请指定议题以存放提案');
  }
  const marked = await rows(db, sql`update a2a_threads set adopted_targets_json=adopted_targets_json || jsonb_build_array(${input.target}::text),
    updated_at=now() where id=${thread.id} and not (adopted_targets_json ? ${input.target}) returning id`);
  if (!marked.length) {
    // Earlier clients could record a receipt without creating a proposal or a project experience.
    const protocol = 'adopt.' + input.target;
    const previous = input.experience || input.target === 'proposal'
      ? (await rows<{ protocol_meta: string; artifact_title: string }>(db, sql`select protocol_meta, artifact_title from a2a_messages
          where thread_id=${thread.id} and kind='system_event' and protocol_meta in (${protocol}, ${protocol + '.saved'})
          order by id desc limit 1`))[0] : undefined;
    if (previous?.protocol_meta !== protocol || previous.artifact_title !== '采纳回执') {
      throw new DomainError('conflict', '此结论已采纳至该目标');
    }
    await db.update(schema.a2aThreads).set({ updated_at: new Date() }).where(eq(schema.a2aThreads.id, BigInt(thread.id)));
  }
  const recordedAt = new Date().toISOString();
  let artifactCode: string | undefined;
  let artifactTitle = '采纳回执';
  if (input.target === 'evidence' && task) {
    const [evidence] = await db.insert(schema.evidences).values({ task_id: BigInt(task.id), type: 'manual', result: 'inconclusive',
      summary: input.summary, report_uri: '/agent/collab?thread=' + thread.code, recorded_at: recordedAt }).returning({ code: schema.evidences.code });
    if (!evidence) throw new Error('Task evidence was not created');
    artifactCode = evidence.code;
    artifactTitle = '任务证据';
  } else if (input.target === 'proposal' && proposalTopic) {
    const topicId = BigInt(proposalTopic);
    const [current] = await db.select().from(schema.requirementTopics).where(eq(schema.requirementTopics.id, topicId)).for('update');
    if (!current || String(current.project_id) !== thread.project_id || current.status === 'archived') throw new DomainError('conflict', '议题不可用');
    const [entry] = await db.insert(schema.requirementTopicEntries).values({ topic_id: topicId, entry_type: 'alternative', content: input.summary,
      source_entity_type: 'a2a_thread', source_entity_code: thread.code, author_principal_id: actor.id, created_at: recordedAt })
      .returning({ code: schema.requirementTopicEntries.code });
    await db.update(schema.requirementTopics).set({ updated_at: recordedAt }).where(eq(schema.requirementTopics.id, topicId));
    if (!entry) throw new Error('Topic proposal was not created');
    artifactCode = entry.code;
    artifactTitle = '议题提案';
  } else if (input.experience) {
    if (process.env.TSP_MEMORY_ENABLED !== '1') throw new DomainError('memory_forbidden', '当前平台未启用经验写入。');
    artifactCode = await saveProjectExperience(db, actor.code, thread.project_code, thread.code, input.experience);
    artifactTitle = '项目经验';
  }
  const receipt = await audit(db, actor, thread, 'a2a.adopt.' + input.target, { target: input.target, artifact_code: artifactCode ?? null });
  await db.insert(schema.a2aMessages).values({ thread_id: BigInt(thread.id), kind: 'system_event', sender_principal_id: actor.id,
    content: input.summary, protocol_meta: input.experience ? 'adopt.experience.saved' : 'adopt.' + input.target,
    artifact_title: artifactTitle, artifact_code: artifactCode ?? receipt,
    base_snapshot: thread.base_snapshot });
  return threadDetail(db, actor, thread);
}
