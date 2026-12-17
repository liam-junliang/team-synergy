import { createHash, randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, gt, inArray, isNull, lte, ne, notLike, or, sql, type SQL } from 'drizzle-orm';
import { createPublicCode, listCurrentProjectMaterialCandidates, visibleProjectIds, type AccessDb } from '@team-synergy/application';
import { A2A_MAX_JSON_BYTES, AGENT_ONLINE_HEARTBEAT_TTL_MS, ROUNDTABLE_CONTEXT_MAX_BYTES, type CollabCitation } from '@team-synergy/contracts';
import { DomainError, type PollAgentInbox, type SendAgentMessage, type ReplyAgentTask } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentProjectAccess, allowedInboxTask, canAccessPrivateChat, heartbeatAgent, visibleInboxSender, type AgentTx } from './agent-identity.js';
import { inboundPolicy, inboundPolicySql, inboxPagePolicy, wakeableSource } from './agent-inbound-policy.js';
import { assertCollabCitations } from './agent-collab-citations.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';
import { automaticRoute, reservedInboxScope } from './agent-executors.js';
import { roundtableContext } from './agent-roundtable.js';

const { a2aThreads: threads, a2aTasks: tasks, a2aMessages: messages, registeredAgents: agents,
  users, projects, projectAgentBindings: bindings } = schema;
const forbidden = () => new DomainError('forbidden', '当前凭据无权访问该协作对象');
const invalid = (message: string) => new DomainError('validation_failed', message);
const automaticLeaseDuration = sql`interval '3 minutes'`;

export function checkTextBudget(value: string) {
  if (Buffer.byteLength(value) > A2A_MAX_JSON_BYTES) throw new DomainError('a2a_payload_too_large', 'A2A 内容超过 64 KiB');
  if (value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) throw invalid('内容含有无效字符');
}

export async function checkJsonBudget(db: AccessDb, value: unknown) {
  const json = JSON.stringify(value);
  checkTextBudget(json);
  // PG jsonb rejects UTF-16 surrogate code units and NUL even when escaped in the wire JSON.
  if (/(?:^|[^\\])(?:\\\\)*\\u(?:0000|d[89ab][0-9a-f]{2}|d[c-f][0-9a-f]{2})/i.test(json)) throw invalid('JSON 含有无效字符');
  const result = await db.execute<{ bytes: number }>(sql`select octet_length(${json}::jsonb::text) as bytes`);
  if (Number(result.rows[0]?.bytes) > A2A_MAX_JSON_BYTES) throw new DomainError('a2a_payload_too_large', 'A2A 数据超过 64 KiB');
}

async function validatePayload(db: AccessDb, parts: unknown[], citations: CollabCitation[], content: string, artifact?: string) {
  checkTextBudget(content);
  if (artifact) checkTextBudget(artifact);
  if (parts.length) await checkJsonBudget(db, parts);
  if (citations.length) await checkJsonBudget(db, citations);
}

async function lockMessageKey(db: AccessDb, agentCode: string, key: string) {
  checkTextBudget(key);
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${agentCode + ':' + key}, 0))`);
}

export async function activeAgent(db: AccessDb, code?: string, principalCode?: string) {
  if (!code) throw forbidden();
  const [agent] = await db.select({ agent: agents }).from(agents).innerJoin(users, eq(users.id, agents.principal_id))
    .where(and(eq(agents.code, code), isNull(agents.revoked_at), eq(users.status, 'active'), isNull(users.deleted_at),
      eq(users.pending_deletion, false), eq(users.must_change_password, false), principalCode ? eq(users.code, principalCode) : undefined));
  if (!agent) throw forbidden();
  return agent.agent;
}

export async function agentProjectIds(db: AccessDb, agent: typeof agents.$inferSelect, projectCode?: string | null, capability: 'read' | 'write' = 'read') {
  const accessible = await visibleProjectIds(db, agent.principal_id, projectCode ?? undefined, capability);
  const rows = await db.select({ id: projects.id }).from(bindings).innerJoin(projects, eq(projects.id, bindings.project_id))
    .where(and(eq(bindings.agent_id, agent.id), eq(bindings.enabled, true), eq(projects.status, 'active'), inArray(projects.id, accessible)));
  return rows.map(row => row.id);
}

// A web user can explicitly relay a public, read-only question through their own member.
// Delivery needs a verified sender and project, never a fabricated MCP credential.
type MessageSender = Pick<RemoteMcpGrant, 'agentCode' | 'principalCode' | 'projectCode' | 'allowTaskWrite' |
  'harnessKind' | 'authorizeAgentWrite' | 'credentialKind' | 'managedScope' | 'backgroundExecutor'>;

async function validateRefs(db: AccessDb, grant: MessageSender, project: string | null, citations: CollabCitation[]) {
  if (!citations.length) return;
  if (!project) throw invalid('资料引用需要明确的项目范围');
  await assertCollabCitations(db, project, grant.principalCode, citations);
}

export async function accessibleAgentTasks(db: AccessDb, grant: RemoteMcpGrant, onlyTarget?: string) {
  if (grant.managedScope?.read_only) throw forbidden();
  const agent = await activeAgent(db, grant.agentCode, grant.principalCode);
  const allowed = await agentProjectIds(db, agent, grant.projectCode);
  const visibility = or(canAccessPrivateChat(grant) ? and(eq(threads.visibility, 'private'), eq(threads.owner_principal_id, agent.principal_id)) : undefined,
    and(eq(threads.visibility, 'public'), inArray(threads.project_id, allowed)));
  const writable = grant.allowTaskWrite ? await visibleProjectIds(db, agent.principal_id, grant.projectCode ?? undefined, 'write') : [];
  const recipient = and(eq(tasks.target_agent_id, agent.id), allowedInboxTask(grant.allowTaskWrite, writable));
  const participant = or(eq(tasks.requester_agent_id, agent.id),
    recipient);
  const target = onlyTarget ? await activeAgent(db, onlyTarget) : undefined;
  return { agent, predicate: and(visibility, participant, target && eq(tasks.target_agent_id, target.id)), recipient: and(visibility, recipient) };
}

// Any lock can wait. Acquire thread then task, pin the credential, and let the caller re-read project access.
export async function lockAgentTask(tx: AgentTx, grant: RemoteMcpGrant, where: SQL | undefined) {
  if (!where) throw forbidden();
  const [locked] = await tx.select({ id: tasks.id }).from(tasks).innerJoin(threads, eq(threads.id, tasks.thread_id))
    .where(where).for('update', { of: threads });
  if (!locked) return;
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, locked.id)).for('update');
  await grant.authorizeAgentWrite?.(tx);
  return locked;
}

export function taskQuery(db: AccessDb) {
  const { tasks: work, features, requirementTopics: topics } = schema;
  // Links belong to the thread's original project. A moved record must disappear, not the consultation.
  const linked = db.select({ id: work.id, code: work.code, projectId: features.project_id }).from(work)
    .innerJoin(features, eq(features.id, work.feature_id)).as('linked_task');
  const { agentCollaborations: sessions, agentCollaborationEvents: events } = schema;
  return db.select({ task: tasks, thread: threads, projectCode: projects.code, taskCode: linked.code, topicCode: topics.code,
    collaborationCode: sessions.code, questionCode: events.code, leadCode: agents.code, leadRevision: sessions.lead_revision }).from(tasks)
    .innerJoin(threads, eq(tasks.thread_id, threads.id)).leftJoin(projects, eq(projects.id, threads.project_id))
    .leftJoin(events, eq(events.a2a_task_id, tasks.id))
    .leftJoin(sessions, and(eq(sessions.id, events.collaboration_id), eq(sessions.project_id, threads.project_id), eq(threads.visibility, 'public')))
    .leftJoin(agents, eq(agents.id, sessions.lead_agent_id))
    .leftJoin(linked, and(eq(linked.id, threads.task_id), eq(linked.projectId, threads.project_id)))
    .leftJoin(topics, and(eq(topics.id, threads.topic_id), eq(topics.project_id, threads.project_id)));
}

export async function unreadAgentInboxCount(db: AccessDb, grant: RemoteMcpGrant, wakeOnly = false) {
  const { agent, recipient } = await accessibleAgentTasks(db, grant);
  const [total] = await db.select({ value: count() }).from(tasks).innerJoin(threads, eq(tasks.thread_id, threads.id))
    .where(and(recipient, eq(tasks.unread_by_target, true), wakeOnly ? wakeableSource(agent) : undefined));
  return total?.value ?? 0;
}

async function authorizeDelivery(db: AccessDb, grant: MessageSender, sender: typeof agents.$inferSelect,
  target: typeof agents.$inferSelect, projectCode: string | null, write: boolean) {
  if (write && !grant.allowTaskWrite) throw forbidden();
  if (!projectCode) {
    if (!canAccessPrivateChat(grant) || sender.principal_id !== target.principal_id) throw forbidden();
    return null;
  }
  const { project } = await agentProjectAccess(db, grant, projectCode, write);
  if (!(await agentProjectIds(db, target, projectCode, write ? 'write' : 'read')).includes(project.id)) throw forbidden();
  return project.id;
}

export async function sendAgentMessage(db: AccessDb, grant: MessageSender, input: SendAgentMessage, wireParts?: unknown[],
  protocol?: { taskId?: string; newContextId?: string; payload?: Record<string, unknown> }) {
  if (grant.managedScope?.read_only || grant.backgroundExecutor) throw forbidden();
  const parts = wireParts ?? [];
  await validatePayload(db, parts, input.citations, input.content, input.artifact_code);
  const projectCode = input.projectCode ?? (input.visibility === 'private' && canAccessPrivateChat(grant) ? null : grant.projectCode);
  const visibility = input.visibility ?? (projectCode ? 'public' : 'private');
  if ((visibility === 'public') !== Boolean(projectCode) || (!projectCode && (input.task_code || input.topic_code))) {
    throw invalid('公开协作必须指定项目，私有协作仅限本人分身');
  }
  const write = input.task_kind === 'write_delegation';
  return db.transaction(async tx => {
    if (input.idempotency_key && grant.agentCode) await lockMessageKey(tx, grant.agentCode, input.idempotency_key);
    const contextId = input.context_id ?? protocol?.newContextId;
    if (protocol?.newContextId) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'a2a-context:' + protocol.newContextId}, 0))`);
    const context = contextId ? (await tx.select().from(threads).where(eq(threads.a2a_context_id, contextId)).for('update'))[0] : undefined;
    await grant.authorizeAgentWrite?.(tx);
    const sender = await activeAgent(tx, grant.agentCode, grant.principalCode);
    const target = await activeAgent(tx, input.target_agent_code);
    const same = target.principal_id === sender.principal_id;
    const projectId = await authorizeDelivery(tx, grant, sender, target, projectCode, write);
    await validateRefs(tx, grant, projectCode, input.citations);
    const formalTask = input.task_code && projectId ? (await tx.select({ id: schema.tasks.id, snapshot: schema.tasks.base_snapshot })
      .from(schema.tasks).innerJoin(schema.features, eq(schema.features.id, schema.tasks.feature_id))
      .where(and(eq(schema.tasks.code, input.task_code), eq(schema.features.project_id, projectId))))[0] : undefined;
    const topic = input.topic_code && projectId ? (await tx.select().from(schema.requirementTopics)
      .where(and(eq(schema.requirementTopics.code, input.topic_code), eq(schema.requirementTopics.project_id, projectId))))[0] : undefined;
    if ((input.task_code && !formalTask) || (input.topic_code && !topic)) throw forbidden();
    const signature = createHash('sha256').update(JSON.stringify({ input, parts, protocol })).digest('hex');
    const payload = { signature, ...(protocol?.payload ? { protocol: protocol.payload } : {}) };
    await checkJsonBudget(tx, payload);
    const online = target.last_heartbeat_at !== null && Date.now() - target.last_heartbeat_at.getTime() < AGENT_ONLINE_HEARTBEAT_TTL_MS;
    const receipt = (thread: typeof threads.$inferSelect, task: typeof tasks.$inferSelect, messageCode: string) => ({
      thread_code: thread.code, context_id: thread.a2a_context_id, a2a_task_code: task.code, a2a_task_id: task.a2a_task_id,
      message_code: messageCode, gate_status: task.gate_status,
      delivery: task.gate_status === 'pending' ? 'pending_gate' : task.gate_status === 'rejected' ? 'rejected' :
        !online ? 'queued_offline' : inboundPolicy(target, same) === 'inbox_only' ? 'queued_inbox' : 'delivered_online',
    });
    if (input.idempotency_key) {
      const [existing] = await tx.select({ task: tasks, thread: threads, messageCode: messages.code })
        .from(messages).innerJoin(tasks, eq(tasks.id, messages.a2a_task_id)).innerJoin(threads, eq(threads.id, tasks.thread_id))
        .where(and(eq(messages.sender_agent_id, sender.id), eq(messages.idempotency_key, input.idempotency_key)));
      if (existing) {
        if ((existing.task.task_payload_json as { signature?: string }).signature !== signature || existing.thread.project_id !== projectId)
          throw new DomainError('idempotency_conflict', '幂等键已用于另一请求');
        return receipt(existing.thread, existing.task, existing.messageCode);
      }
    }
    const gate = write ? 'pending' : 'not_required';
    const status = gate === 'pending' ? 'awaiting_gate' : 'active';
    if ((input.context_id && !context) || (context && (context.visibility !== visibility || context.project_id !== projectId ||
      (!projectId && context.owner_principal_id !== sender.principal_id) || (formalTask && context.task_id !== formalTask.id) ||
      (topic && context.topic_id !== topic.id)))) throw forbidden();
    const thread = context ?? (await tx.insert(threads).values({
      code: createPublicCode(), a2a_context_id: protocol?.newContextId ?? randomUUID(), visibility, project_id: projectId,
      owner_principal_id: sender.principal_id, task_id: formalTask?.id, topic_id: topic?.id, base_snapshot: formalTask?.snapshot,
      title: input.title ?? Array.from(input.content).slice(0, 120).join(''), status, same_principal_self_check: same,
    }).returning())[0];
    if (!thread) throw new Error('Thread creation failed');
    const [task] = await tx.insert(tasks).values({ code: createPublicCode(), a2a_task_id: protocol?.taskId ?? randomUUID(), thread_id: thread.id,
      requester_principal_id: sender.principal_id, requester_agent_id: sender.id, target_principal_id: target.principal_id,
      target_agent_id: target.id, task_kind: input.task_kind, a2a_state: 'submitted', gate_status: gate,
      unread_by_target: gate !== 'pending', task_payload_json: payload }).returning();
    if (!task) throw new Error('Task creation failed');
    if (context) {
      if (context.same_principal_self_check && (!same || context.owner_principal_id !== sender.principal_id)) {
        await tx.update(threads).set({ same_principal_self_check: false }).where(eq(threads.id, context.id));
      }
      await refreshThreadStatus(tx, context.id);
    }
    const [message] = await tx.insert(messages).values({ thread_id: thread.id, a2a_task_id: task.id, code: createPublicCode(),
      kind: 'agent_message', sender_principal_id: sender.principal_id, sender_agent_id: sender.id, sender_profile: sender.default_profile,
      sender_harness_kind: grant.harnessKind,
      content: input.content, parts_json: parts, citations_json: input.citations, artifact_title: input.artifact_title, protocol_meta: protocol ? 'a2a.message' : null,
      artifact_code: input.artifact_code, idempotency_key: input.idempotency_key, base_snapshot: thread.base_snapshot }).returning({ code: messages.code });
    if (!message) throw new Error('Message creation failed');
    return receipt(thread, task, message.code);
  });
}

const inboxMessageLimit = 32;
const inboxPageBytes = 120_000;
const inboxPageOverheadBytes = 384; // Capabilities, policy, cursor and array envelope.

type InboxRow = Awaited<ReturnType<typeof taskQuery>>[number];

export function isAgentReply(message: Pick<typeof messages.$inferSelect, 'kind' | 'protocol_meta' | 'sender_agent_id'>, task: InboxRow['task']) {
  // Self-consultations have one sender for both roles. Older replies between distinct agents may lack a marker.
  return message.kind === 'agent_message' && (message.protocol_meta?.startsWith('a2a.reply') ||
    (task.requester_agent_id !== task.target_agent_id && message.sender_agent_id === task.target_agent_id));
}

export function agentTaskContext({ task, thread, projectCode, taskCode, topicCode, collaborationCode, questionCode, leadCode, leadRevision }: InboxRow) {
  return { a2a_task_code: task.code, thread_code: thread.code, project_code: projectCode, task_code: taskCode, topic_code: topicCode,
    ...(collaborationCode && { collaboration_code: collaborationCode, question_event_code: questionCode,
      lead_agent_code: leadCode, lead_revision: leadRevision }),
    task_kind: task.task_kind, gate_status: task.gate_status, gate_note: task.gate_note };
}

function inboxHeader(row: InboxRow, agent: typeof agents.$inferSelect) {
  const { task } = row;
  return { ...agentTaskContext(row), a2a_task_id: task.a2a_task_id, context_id: row.thread.a2a_context_id, state: task.a2a_state,
    inbound_policy: task.target_agent_id === agent.id ? inboundPolicy(agent, task.requester_principal_id === task.target_principal_id) : undefined };
}

function inboxMessageScope(task: InboxRow['task'] | typeof tasks) {
  return and(eq(messages.thread_id, task.thread_id),
    or(eq(messages.a2a_task_id, task.id), and(isNull(messages.a2a_task_id), inArray(messages.kind, ['human_ruling', 'human_note', 'system_event']))));
}

// An automatic claim must not mark a human takeover or an existing reply as read. Use the same
// task and thread events as the locked reply check, before the limit so they cannot starve new work.
const latestIsPendingRequest = sql<boolean>`(select ${messages.kind} = 'agent_message'
  and ${messages.sender_agent_id} = ${tasks.requester_agent_id}
  and case when ${tasks.unread_by_target} then ${messages.id} > ${tasks.inbox_cursor_id}
    else ${messages.id} = ${tasks.inbox_cursor_id} end
  and coalesce(${messages.protocol_meta}, '') not like 'a2a.reply%'
  from ${messages} where ${inboxMessageScope(tasks)} order by ${messages.id} desc limit 1)`;

function pendingInboxMessages(task: InboxRow['task']) {
  return and(inboxMessageScope(task), gt(messages.id, task.inbox_cursor_id),
    // Self-addressed consultations still deliver the original request.
    task.requester_agent_id !== task.target_agent_id ? or(isNull(messages.sender_agent_id), ne(messages.sender_agent_id, task.target_agent_id)) : undefined,
    or(isNull(messages.protocol_meta), notLike(messages.protocol_meta, 'a2a.reply%')));
}

async function inboxMessages(db: AccessDb, { task, thread }: InboxRow, history?: PollAgentInbox) {
  let after = 0n;
  if (history?.cursor) {
    const [marker] = await db.select({ id: messages.id }).from(messages).where(and(inboxMessageScope(task), eq(messages.code, history.cursor)));
    if (!marker) throw invalid('当前协作任务的回读游标无效');
    after = marker.id;
  }
  // Only a due automatic retry may claim a read task. Replay its exact request without rewinding the cursor.
  const scope = history ? and(inboxMessageScope(task), gt(messages.id, after)) : task.unread_by_target
    ? pendingInboxMessages(task) : and(inboxMessageScope(task), eq(messages.id, task.inbox_cursor_id));
  const page = await db.select({ message: messages, registeredKind: agents.harness_kind,
    sender_agent_code: agents.code, sender_agent_handle: agents.handle, sender_display_name: agents.display_name }).from(messages)
    .leftJoin(agents, and(eq(agents.id, messages.sender_agent_id), eq(messages.kind, 'agent_message'),
      visibleInboxSender(thread.project_id, thread.owner_principal_id))).where(scope)
    .orderBy(asc(messages.id)).limit((history?.limit ?? inboxMessageLimit) + 1);
  const refs = page.flatMap(({ message }) => message.citations_json as CollabCitation[]);
  const sources = thread.project_id && refs.length ? await listCurrentProjectMaterialCandidates(db, {
    projectId: thread.project_id, revisionCodes: [...new Set(refs.map(ref => ref.source_citation))],
  }) : [];
  const allowed = new Set(sources.map(source => source.sourceCitation));
  return page.map(({ message: m, registeredKind, ...sender }) => ({ id: m.id, item: { message_code: m.code, kind: m.kind, content: m.content,
    ...sender,
    sender_harness_kind: m.sender_harness_kind ?? registeredKind,
    role: m.kind === 'system_event' ? 'system' : m.kind !== 'agent_message' ? 'human' :
      isAgentReply(m, task) ? 'responder' : 'requester',
    citations: (m.citations_json as CollabCitation[]).filter(ref => allowed.has(ref.source_citation)),
    parts: m.parts_json, artifact_title: m.artifact_title, artifact_code: m.artifact_code } }));
}

function inboxProjectScope(grant: RemoteMcpGrant, input: PollAgentInbox | ReplyAgentTask) {
  const projectCode = input.projectCode ?? grant.projectCode;
  if (grant.projectCode && grant.projectCode !== projectCode) throw forbidden();
  if (input.include_private && (grant.credentialKind !== 'derived' || !canAccessPrivateChat(grant) || !projectCode)) throw forbidden();
  if (!projectCode) return;
  return or(eq(projects.code, projectCode), input.include_private ? eq(threads.visibility, 'private') : undefined);
}

export async function pollAgentInbox(db: Db, grant: RemoteMcpGrant, input: PollAgentInbox) {
  const { limit, projectCode, recover_open: recover, a2a_task_code: code, cursor } = input;
  if (recover && code) throw invalid('请单独查询未结任务列表或单项协作历史');
  if (cursor && !recover && !code) throw invalid('仅回读时可以使用游标');
  if (input.automatic_only && (recover || code)) throw invalid('自动领取不能与回读同时使用');
  if (grant.backgroundExecutor && !input.automatic_only && !recover && !code) throw forbidden();
  const project = inboxProjectScope(grant, input);
  const capabilities = { recover_open: true, reply_idempotency: true, conditional_auto_reply: true, automatic_only: true,
    include_private: grant.credentialKind === 'derived' && canAccessPrivateChat(grant) };
  return db.transaction(async tx => {
    // The heartbeat can wait behind a policy or binding change. Resolve permissions only after it acquires the row.
    if (!recover && !code) {
      if (!grant.agentCode) throw forbidden();
      await heartbeatAgent(tx, grant, grant.agentCode);
      await grant.authorizeAgentWrite?.(tx);
    }
    const { agent, recipient, predicate } = await accessibleAgentTasks(tx, grant);
    if (projectCode) await agentProjectAccess(tx, grant, projectCode);
    if (recover) {
      // An earlier page can finish before the next call. Resolve its anchor under the same ACL, regardless of state.
      const [marker] = cursor ? await taskQuery(tx).where(and(project, recipient, eq(tasks.code, cursor))) : [];
      if (cursor && !marker) throw invalid('当前收件箱的回读游标无效');
      const open = await taskQuery(tx).where(and(project, recipient, inArray(tasks.a2a_state, ['submitted', 'working', 'input-required']),
        marker ? gt(tasks.id, marker.task.id) : undefined)).orderBy(asc(tasks.id)).limit(limit + 1);
      const items = [];
      let bytes = inboxPageOverheadBytes;
      for (const row of open.slice(0, limit)) {
        // Approval conditions must arrive intact, even if that means returning fewer tasks.
        const item = { ...inboxHeader(row, agent), title: row.thread.title, unread: row.task.unread_by_target };
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (items.length && bytes > inboxPageBytes) break;
        items.push(item);
      }
      const hasMore = open.length > items.length;
      return { items, capabilities, inbound_policy: inboxPagePolicy(agent, items), has_more: hasMore,
        next_cursor: hasMore ? items.at(-1)?.a2a_task_code : undefined };
    }
    const unread = eq(tasks.unread_by_target, true);
    const route = input.automatic_only ? await automaticRoute(tx, agent.id, grant) : undefined;
    const reserved = !code && !route ? await reservedInboxScope(tx, agent.id, canAccessPrivateChat(grant)) : undefined;
    const eligible = and(wakeableSource(agent), eq(tasks.task_kind, 'readonly_consult'),
      inArray(tasks.a2a_state, ['submitted', 'working']), latestIsPendingRequest);
    const claimable = route
      ? and(route.predicate, or(unread, lte(tasks.automatic_retry_at, sql`statement_timestamp()`)), eligible)
      : and(unread, reserved ? sql`not coalesce(${and(reserved, eligible)}, false)` : undefined);
    const rows = code ? await taskQuery(tx).where(and(project, predicate, eq(tasks.code, code))) :
      await taskQuery(tx).where(and(project, recipient, claimable))
        .orderBy(asc(tasks.updated_at), asc(tasks.id)).limit(limit + 1).for('update', { of: tasks, skipLocked: true });
    if (code && !rows.length) throw forbidden();
    const items = [];
    let hasMore = rows.length > limit;
    let nextCursor: string | undefined;
    let bytes = inboxPageOverheadBytes;
    for (const row of rows.slice(0, limit)) {
      const { task } = row;
      const page = await inboxMessages(tx, row, code ? input : undefined);
      const header = inboxHeader(row, agent);
      bytes += Buffer.byteLength(JSON.stringify(header)) + 20;
      const session = code && row.projectCode && row.collaborationCode && row.questionCode
        ? [row.projectCode, row.collaborationCode, row.questionCode] as const : undefined;
      if (session) bytes += ROUNDTABLE_CONTEXT_MAX_BYTES + 20;
      const delivered = [];
      for (const entry of page.slice(0, code ? limit : inboxMessageLimit)) {
        const size = Buffer.byteLength(JSON.stringify(entry.item)) + 1;
        // A single bounded message is indivisible, even when it fills more than one normal page.
        if ((items.length || delivered.length) && bytes + size > inboxPageBytes) break;
        delivered.push(entry);
        bytes += size;
      }
      const pending = delivered.length < page.length;
      if (delivered.length || !pending) {
        const roundtable = !pending && session ? await roundtableContext(tx, grant, ...session) : undefined;
        items.push({ ...header, messages: delivered.map(entry => entry.item), ...(roundtable && { roundtable }) });
        if (code) nextCursor = pending ? delivered.at(-1)?.item.message_code : undefined;
        else {
          const claimed = input.automatic_only && !pending && delivered.length > 0;
          const expires = sql`statement_timestamp() + ${automaticLeaseDuration}`;
          await tx.update(tasks).set({
            unread_by_target: pending, inbox_cursor_id: delivered.at(-1)?.id ?? task.inbox_cursor_id,
            // Arm once when the last unread page is delivered. A retry consumes its slot in this same transaction.
            automatic_retry_at: claimed && task.unread_by_target ? expires : null,
            automatic_session_id: claimed && route?.sessionId ? route.sessionId : null,
            automatic_lease_until: claimed && route?.sessionId ? expires : null,
          }).where(eq(tasks.id, task.id));
        }
      }
      if (pending) { hasMore = true; break; }
    }
    return { items, capabilities, inbound_policy: inboxPagePolicy(agent, items), has_more: hasMore, next_cursor: nextCursor };
  }, recover || code ? { isolationLevel: 'repeatable read', accessMode: 'read only' } : undefined);
}

// The thread and task are locked. Read the same events as history, including a human taking over.
// Do not fetch message bodies or mistake a reply from a self-addressed consultation for a new request.
async function checkAutomaticReply(tx: AgentTx, grant: RemoteMcpGrant, task: InboxRow['task'], code: string) {
  const stale = () => new DomainError('auto_reply_stale', '收件策略或请求已变化，自动答复已停止。请回读最新协作记录。');
  if (task.automatic_session_id && !grant.backgroundExecutor) throw stale();
  if (task.task_kind !== 'readonly_consult' || !['submitted', 'working'].includes(task.a2a_state)) throw stale();
  const [latest] = await tx.select({ code: messages.code, kind: messages.kind, sender_agent_id: messages.sender_agent_id,
    protocol_meta: messages.protocol_meta }).from(messages)
    .innerJoin(agents, and(eq(agents.id, task.target_agent_id), isNull(agents.revoked_at),
      ne(inboundPolicySql(task.requester_principal_id === task.target_principal_id), 'inbox_only')))
    .where(inboxMessageScope(task)).orderBy(desc(messages.id)).limit(1).for('share', { of: agents });
  if (!latest || latest.code !== code || latest.kind !== 'agent_message' ||
    latest.sender_agent_id !== task.requester_agent_id || isAgentReply(latest, task)) throw stale();
  const route = await automaticRoute(tx, task.target_agent_id, grant, task.automatic_session_id);
  const [allowed] = await tx.select({ id: threads.id }).from(threads).innerJoin(tasks, eq(tasks.thread_id, threads.id))
    .where(and(eq(tasks.id, task.id), route.predicate, grant.backgroundExecutor ? and(
      route.sessionId ? eq(tasks.automatic_session_id, route.sessionId) : sql`false`,
      gt(tasks.automatic_lease_until, sql`clock_timestamp()`),
      sql`${tasks.automatic_lease_until} - ${automaticLeaseDuration} >= ${route.changed}`) : undefined));
  if (!allowed) throw stale();
}

// A direct reply from history can acknowledge only the first pending item. Never skip a note or a follow-up.
async function replyInboxProgress(tx: AgentTx, task: InboxRow['task'], input: ReplyAgentTask) {
  if (!task.unread_by_target || !task.requester_agent_id || !['completed', 'failed'].includes(input.state)) return;
  // Only a checked conditional reply identifies a particular follow-up. A manual answer identifies the original request.
  const answered = input.auto_reply_to ? eq(messages.code, input.auto_reply_to) : eq(messages.id,
    tx.select({ id: messages.id }).from(messages).where(and(eq(messages.a2a_task_id, task.id), eq(messages.kind, 'agent_message')))
      .orderBy(asc(messages.id)).limit(1));
  const [first, next] = await tx.select({ id: messages.id, sender: messages.sender_agent_id, answered })
    .from(messages).where(pendingInboxMessages(task)).orderBy(asc(messages.id)).limit(2);
  if (first?.answered && first.sender === task.requester_agent_id) return { inbox_cursor_id: first.id, unread_by_target: !!next };
}

export async function replyAgentTask(db: Db, grant: RemoteMcpGrant, input: ReplyAgentTask) {
  if (grant.backgroundExecutor && (!input.auto_reply_to || !input.idempotency_key || input.state !== 'completed')) throw forbidden();
  const project = inboxProjectScope(grant, input);
  await validatePayload(db, [], input.citations, input.content, input.artifact_code);
  return db.transaction(async tx => {
    if (input.idempotency_key && grant.agentCode) await lockMessageKey(tx, grant.agentCode, input.idempotency_key);
    const initial = await accessibleAgentTasks(tx, grant);
    const locked = await lockAgentTask(tx, grant, and(initial.recipient, eq(tasks.code, input.a2a_task_code)));
    if (!locked) throw forbidden();
    const { agent, recipient } = await accessibleAgentTasks(tx, grant);
    if (input.include_private && input.projectCode) await agentProjectAccess(tx, grant, input.projectCode);
    const [row] = await taskQuery(tx).where(and(project, recipient, eq(tasks.id, locked.id)));
    if (!row) throw forbidden();
    const { thread, task, projectCode } = row;
    const receipt = (code: string) => ({ message_code: code, thread_code: thread.code, a2a_task_code: task.code, state: input.state });
    let protocol = 'a2a.reply';
    if (input.idempotency_key) {
      // Match the original response even after a later reply has advanced the task to a terminal state.
      const body = [input.state, input.content, input.artifact_title, input.artifact_code, input.citations];
      if (input.auto_reply_to) body.push(input.auto_reply_to);
      protocol += ':' + createHash('sha256').update(JSON.stringify(body)).digest('hex');
      const [prior] = await tx.select({ code: messages.code, taskId: messages.a2a_task_id, protocol: messages.protocol_meta })
        .from(messages).where(and(eq(messages.sender_agent_id, agent.id), eq(messages.idempotency_key, input.idempotency_key)));
      if (prior) {
        if (prior.taskId !== task.id || prior.protocol !== protocol) throw new DomainError('idempotency_conflict', '幂等键已用于另一请求');
        return receipt(prior.code);
      }
    }
    if (input.auto_reply_to) await checkAutomaticReply(tx, grant, task, input.auto_reply_to);
    if (!['working', 'submitted', 'input-required'].includes(task.a2a_state)) throw new DomainError('conflict', '当前协作任务不可答复');
    await validateRefs(tx, grant, projectCode, input.citations);
    const progress = await replyInboxProgress(tx, task, input);
    const [message] = await tx.insert(messages).values({ code: createPublicCode(), thread_id: thread.id, a2a_task_id: task.id,
      kind: 'agent_message', sender_principal_id: agent.principal_id, sender_agent_id: agent.id, sender_profile: agent.default_profile,
      sender_harness_kind: grant.harnessKind,
      content: input.content, artifact_title: input.artifact_title, artifact_code: input.artifact_code, citations_json: input.citations,
      protocol_meta: protocol, idempotency_key: input.idempotency_key }).returning({ code: messages.code });
    await tx.update(tasks).set({ a2a_state: input.state, automatic_retry_at: null, automatic_session_id: null,
      automatic_lease_until: null, ...progress, updated_at: new Date() }).where(eq(tasks.id, task.id));
    if (input.auto_reply_to && input.state === 'completed' && grant.credentialKind === 'derived') {
      const sessions = schema.agentDerivedSessions;
      await tx.update(sessions).set({ last_auto_reply_at: new Date() }).where(and(
        eq(sessions.code, grant.connectionCode), eq(sessions.agent_id, agent.id), isNull(sessions.revoked_at)));
    }
    await refreshThreadStatus(tx, thread.id);
    if (!message) throw new Error('Reply creation failed');
    return receipt(message.code);
  });
}

export async function refreshThreadStatus(db: AccessDb, threadId: bigint) {
  // A thread can contain unrelated requests or a published excerpt without any tasks.
  await db.execute(sql`update a2a_threads set updated_at = now(), status = coalesce((
    select case when bool_or(gate_status = 'pending') then 'awaiting_gate'
      when bool_or(a2a_state = 'input-required') then 'awaiting_ruling'
      when bool_or(a2a_state in ('submitted','working')) then 'active'
      when bool_and(a2a_state = 'rejected') then 'rejected' else 'completed' end
    from a2a_tasks where thread_id = ${threadId} group by thread_id), status) where id = ${threadId}`);
}

export async function continueAgentTask(db: Db, grant: RemoteMcpGrant, targetCode: string | undefined,
  input: { taskId: string; contextId?: string; messageId: string; content: string; parts: unknown[]; header: Record<string, unknown> }) {
  if (grant.backgroundExecutor) throw forbidden();
  await validatePayload(db, input.parts, [], input.content);
  return db.transaction(async tx => {
    if (grant.agentCode) await lockMessageKey(tx, grant.agentCode, input.messageId);
    const { agent, predicate } = await accessibleAgentTasks(tx, grant, targetCode);
    const where = and(predicate, eq(tasks.a2a_task_id, input.taskId), eq(tasks.requester_agent_id, agent.id));
    const locked = await lockAgentTask(tx, grant, where);
    if (!locked) throw forbidden();
    const [row] = await taskQuery(tx).where(where);
    if (!row || (input.contextId && row.thread.a2a_context_id !== input.contextId)) throw forbidden();
    const [recipient] = await tx.select({ code: agents.code }).from(agents).where(eq(agents.id, row.task.target_agent_id));
    const target = await activeAgent(tx, recipient?.code);
    await authorizeDelivery(tx, grant, agent, target, row.projectCode, row.task.task_kind === 'write_delegation');
    const signature = createHash('sha256').update(JSON.stringify([input.parts, input.header])).digest('hex');
    const [prior] = await tx.select().from(messages).where(and(eq(messages.sender_agent_id, agent.id), eq(messages.idempotency_key, input.messageId)));
    if (prior) {
      if (prior.a2a_task_id !== row.task.id || prior.protocol_meta !== 'a2a.followup:' + signature) {
        throw new DomainError('idempotency_conflict', 'Message ID already used');
      }
      return;
    }
    if (row.task.a2a_state !== 'input-required' || !['not_required', 'approved'].includes(row.task.gate_status)) {
      throw new DomainError('conflict', 'Task is not awaiting input');
    }
    const [saved] = await tx.insert(messages).values({ thread_id: row.thread.id, a2a_task_id: row.task.id, kind: 'agent_message',
      sender_principal_id: agent.principal_id, sender_agent_id: agent.id, sender_profile: agent.default_profile,
      sender_harness_kind: grant.harnessKind,
      content: input.content, parts_json: input.parts, idempotency_key: input.messageId, protocol_meta: 'a2a.followup:' + signature }).returning({code: messages.code});
    if (!saved) throw new Error('Message creation failed');
    const payload = row.task.task_payload_json;
    const protocol = payload.protocol as { headers?: Record<string, unknown> } | undefined;
    const updated = { ...payload, protocol: { ...protocol, headers: { ...protocol?.headers, [saved.code]: input.header } } };
    await checkJsonBudget(tx, updated);
    await tx.update(tasks).set({ a2a_state: 'submitted', unread_by_target: true, automatic_retry_at: null,
      automatic_session_id: null, automatic_lease_until: null,
      task_payload_json: updated, updated_at: new Date() }).where(eq(tasks.id, row.task.id));
    await refreshThreadStatus(tx, row.thread.id);
  });
}
