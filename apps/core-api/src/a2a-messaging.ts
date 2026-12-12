import { createHash, randomUUID } from 'node:crypto';
import { and, asc, count, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { createPublicCode, listCurrentProjectMaterialCandidates, visibleProjectIds, type AccessDb } from '@team-synergy/application';
import { A2A_MAX_JSON_BYTES, AGENT_ONLINE_HEARTBEAT_TTL_MS, type CollabCitation } from '@team-synergy/contracts';
import { DomainError, type SendAgentMessage, type ReplyAgentTask } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentProjectAccess, heartbeatAgent } from './agent-identity.js';
import { assertCollabCitations } from './agent-collab-citations.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

const { a2aThreads: threads, a2aTasks: tasks, a2aMessages: messages, registeredAgents: agents,
  users, projects, projectAgentBindings: bindings } = schema;
const forbidden = () => new DomainError('forbidden', '当前凭据无权访问该协作对象');
const invalid = (message: string) => new DomainError('validation_failed', message);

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

async function validateRefs(db: AccessDb, grant: RemoteMcpGrant, project: string | null, citations: CollabCitation[]) {
  if (!citations.length) return;
  if (!project) throw invalid('资料引用需要明确的项目范围');
  await assertCollabCitations(db, project, grant.principalCode, citations);
}

export async function accessibleAgentTasks(db: AccessDb, grant: RemoteMcpGrant, onlyTarget?: string) {
  const agent = await activeAgent(db, grant.agentCode, grant.principalCode);
  const allowed = await agentProjectIds(db, agent, grant.projectCode);
  const visibility = or(!grant.projectCode ? and(eq(threads.visibility, 'private'), eq(threads.owner_principal_id, agent.principal_id)) : undefined,
    and(eq(threads.visibility, 'public'), inArray(threads.project_id, allowed)));
  const writable = grant.allowTaskWrite ? await visibleProjectIds(db, agent.principal_id, grant.projectCode ?? undefined, 'write') : [];
  const recipient = and(eq(tasks.target_agent_id, agent.id), inArray(tasks.gate_status, ['approved', 'not_required']),
    or(ne(tasks.task_kind, 'write_delegation'), grant.allowTaskWrite ? or(eq(threads.visibility, 'private'), inArray(threads.project_id, writable)) : undefined));
  const participant = or(eq(tasks.requester_agent_id, agent.id),
    recipient);
  const target = onlyTarget ? await activeAgent(db, onlyTarget) : undefined;
  return { agent, predicate: and(visibility, participant, target && eq(tasks.target_agent_id, target.id)), recipient: and(visibility, recipient) };
}

export function taskQuery(db: AccessDb) {
  return db.select({ task: tasks, thread: threads, projectCode: projects.code }).from(tasks)
    .innerJoin(threads, eq(tasks.thread_id, threads.id)).leftJoin(projects, eq(projects.id, threads.project_id));
}

async function deliverableInbox(db: AccessDb, grant: RemoteMcpGrant) {
  const { agent, recipient } = await accessibleAgentTasks(db, grant);
  return { agent, where: and(recipient, eq(tasks.unread_by_target, true)) };
}

export async function unreadAgentInboxCount(db: AccessDb, grant: RemoteMcpGrant) {
  const { where } = await deliverableInbox(db, grant);
  const [total] = await db.select({ value: count() }).from(tasks).innerJoin(threads, eq(tasks.thread_id, threads.id))
    .where(where);
  return total?.value ?? 0;
}

async function authorizeDelivery(db: AccessDb, grant: RemoteMcpGrant, sender: typeof agents.$inferSelect,
  target: typeof agents.$inferSelect, projectCode: string | null, write: boolean) {
  if (write && !grant.allowTaskWrite) throw forbidden();
  if (!projectCode) {
    if (grant.projectCode || sender.principal_id !== target.principal_id) throw forbidden();
    return null;
  }
  const { project } = await agentProjectAccess(db, grant, projectCode, write);
  if (!(await agentProjectIds(db, target, projectCode, write ? 'write' : 'read')).includes(project.id)) throw forbidden();
  return project.id;
}

export async function sendAgentMessage(db: AccessDb, grant: RemoteMcpGrant, input: SendAgentMessage, wireParts?: unknown[],
  protocol?: { taskId?: string; newContextId?: string; payload?: Record<string, unknown> }) {
  const parts = wireParts ?? [];
  await validatePayload(db, parts, input.citations, input.content, input.artifact_code);
  const projectCode = input.projectCode ?? grant.projectCode;
  const visibility = input.visibility ?? (projectCode ? 'public' : 'private');
  if ((visibility === 'public') !== Boolean(projectCode) || (!projectCode && (input.task_code || input.topic_code))) {
    throw invalid('公开协作必须指定项目，私有协作仅限本人分身');
  }
  const write = input.task_kind === 'write_delegation';
  return db.transaction(async tx => {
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
        !online ? 'queued_offline' : target.inbound_policy === 'inbox_only' ? 'queued_inbox' : 'delivered_online',
    });
    if (input.idempotency_key) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${sender.code + ':' + input.idempotency_key}, 0))`);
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
    const contextId = input.context_id ?? protocol?.newContextId;
    if (protocol?.newContextId) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'a2a-context:' + protocol.newContextId}, 0))`);
    const context = contextId ? (await tx.select().from(threads).where(eq(threads.a2a_context_id, contextId)).for('update'))[0] : undefined;
    if ((input.context_id && !context) || (context && (context.visibility !== visibility || context.project_id !== projectId ||
      (!projectId && context.owner_principal_id !== sender.principal_id) || (formalTask && context.task_id !== formalTask.id) ||
      (topic && context.topic_id !== topic.id)))) throw forbidden();
    const [thread] = context ? await tx.update(threads).set({ updated_at: new Date(),
      same_principal_self_check: context.same_principal_self_check && same && context.owner_principal_id === sender.principal_id,
      status: gate === 'pending' || context.status !== 'awaiting_gate' ? status : context.status })
      .where(eq(threads.id, context.id)).returning() : await tx.insert(threads).values({
        code: createPublicCode(), a2a_context_id: protocol?.newContextId ?? randomUUID(), visibility, project_id: projectId,
        owner_principal_id: sender.principal_id, task_id: formalTask?.id, topic_id: topic?.id, base_snapshot: formalTask?.snapshot,
        title: input.title ?? Array.from(input.content).slice(0, 120).join(''), status, same_principal_self_check: same,
      }).returning();
    if (!thread) throw new Error('Thread creation failed');
    const [task] = await tx.insert(tasks).values({ code: createPublicCode(), a2a_task_id: protocol?.taskId ?? randomUUID(), thread_id: thread.id,
      requester_principal_id: sender.principal_id, requester_agent_id: sender.id, target_principal_id: target.principal_id,
      target_agent_id: target.id, task_kind: input.task_kind, a2a_state: 'submitted', gate_status: gate,
      unread_by_target: gate !== 'pending', task_payload_json: payload }).returning();
    if (!task) throw new Error('Task creation failed');
    const [message] = await tx.insert(messages).values({ thread_id: thread.id, a2a_task_id: task.id, code: createPublicCode(),
      kind: 'agent_message', sender_principal_id: sender.principal_id, sender_agent_id: sender.id, sender_profile: sender.default_profile,
      content: input.content, parts_json: parts, citations_json: input.citations, artifact_title: input.artifact_title, protocol_meta: protocol ? 'a2a.message' : null,
      artifact_code: input.artifact_code, idempotency_key: input.idempotency_key, base_snapshot: thread.base_snapshot }).returning({ code: messages.code });
    if (!message) throw new Error('Message creation failed');
    return receipt(thread, task, message.code);
  });
}

const inboxMessageLimit = 32;
const inboxPageBytes = 120_000;

async function inboxMessages(db: AccessDb, task: typeof tasks.$inferSelect, projectId: bigint | null) {
  const page = await db.select().from(messages).where(and(eq(messages.thread_id, task.thread_id), gt(messages.id, task.inbox_cursor_id),
    or(eq(messages.a2a_task_id, task.id), and(isNull(messages.a2a_task_id), inArray(messages.kind, ['human_ruling', 'human_note', 'system_event']))),
    // Self-addressed consultations still deliver the original request.
    task.requester_agent_id !== task.target_agent_id ? or(isNull(messages.sender_agent_id), ne(messages.sender_agent_id, task.target_agent_id)) : undefined,
    or(isNull(messages.protocol_meta), ne(messages.protocol_meta, 'a2a.reply'))))
    .orderBy(asc(messages.id)).limit(inboxMessageLimit + 1);
  const refs = page.flatMap(m => m.citations_json as CollabCitation[]);
  const sources = projectId && refs.length ? await listCurrentProjectMaterialCandidates(db, {
    projectId, revisionCodes: [...new Set(refs.map(ref => ref.source_citation))],
  }) : [];
  const allowed = new Set(sources.map(source => source.sourceCitation));
  return page.map(m => ({ id: m.id, item: { message_code: m.code, kind: m.kind, content: m.content,
    citations: (m.citations_json as CollabCitation[]).filter(ref => allowed.has(ref.source_citation)),
    parts: m.parts_json, artifact_title: m.artifact_title, artifact_code: m.artifact_code } }));
}

export async function pollAgentInbox(db: Db, grant: RemoteMcpGrant, limit: number, projectCode?: string) {
  return db.transaction(async tx => {
    const { agent, where } = await deliverableInbox(tx, grant);
    if (projectCode) await agentProjectAccess(tx, grant, projectCode);
    await heartbeatAgent(tx, grant, agent.code);
    const unread = await taskQuery(tx).where(and(where, projectCode ? eq(projects.code, projectCode) : undefined))
      .orderBy(asc(tasks.updated_at), asc(tasks.id)).limit(limit + 1).for('update', { of: tasks, skipLocked: true });
    const items = [];
    let hasMore = unread.length > limit;
    let bytes = 128;
    for (const { task, thread } of unread.slice(0, limit)) {
      const page = await inboxMessages(tx, task, thread.project_id);
      const header = { a2a_task_code: task.code, a2a_task_id: task.a2a_task_id, thread_code: thread.code, context_id: thread.a2a_context_id,
        task_kind: task.task_kind, gate_status: task.gate_status, state: task.a2a_state };
      bytes += Buffer.byteLength(JSON.stringify(header)) + 20;
      const delivered = [];
      for (const entry of page.slice(0, inboxMessageLimit)) {
        const size = Buffer.byteLength(JSON.stringify(entry.item)) + 1;
        // A single bounded message is indivisible, even when it fills more than one normal page.
        if ((items.length || delivered.length) && bytes + size > inboxPageBytes) break;
        delivered.push(entry);
        bytes += size;
      }
      const pending = delivered.length < page.length;
      if (delivered.length || !pending) {
        items.push({ ...header, messages: delivered.map(entry => entry.item) });
        await tx.update(tasks).set({ unread_by_target: pending, inbox_cursor_id: delivered.at(-1)?.id ?? task.inbox_cursor_id })
          .where(eq(tasks.id, task.id));
      }
      if (pending) { hasMore = true; break; }
    }
    return { items, inbound_policy: agent.inbound_policy, has_more: hasMore };
  });
}

export async function replyAgentTask(db: Db, grant: RemoteMcpGrant, input: ReplyAgentTask) {
  await validatePayload(db, [], input.citations, input.content, input.artifact_code);
  return db.transaction(async tx => {
    const { agent, predicate } = await accessibleAgentTasks(tx, grant);
    const where = and(predicate, eq(tasks.code, input.a2a_task_code), eq(tasks.target_agent_id, agent.id));
    await taskQuery(tx).where(where).for('update', { of: threads });
    const [row] = await taskQuery(tx).where(where).for('update', { of: tasks });
    if (!row || (input.projectCode && row.projectCode !== input.projectCode)) throw forbidden();
    const { thread, task, projectCode } = row;
    if (!['approved', 'not_required'].includes(task.gate_status) || !['working', 'submitted', 'input-required'].includes(task.a2a_state))
      throw new DomainError('conflict', '当前协作任务不可答复');
    if (task.task_kind === 'write_delegation') {
      if (!grant.allowTaskWrite) throw forbidden();
      if (projectCode) await agentProjectAccess(tx, grant, projectCode, true);
    }
    await validateRefs(tx, grant, projectCode, input.citations);
    const [message] = await tx.insert(messages).values({ code: createPublicCode(), thread_id: thread.id, a2a_task_id: task.id,
      kind: 'agent_message', sender_principal_id: agent.principal_id, sender_agent_id: agent.id, sender_profile: agent.default_profile,
      content: input.content, artifact_title: input.artifact_title, artifact_code: input.artifact_code, citations_json: input.citations,
      protocol_meta: 'a2a.reply' }).returning({ code: messages.code });
    await tx.update(tasks).set({ a2a_state: input.state, updated_at: new Date() }).where(eq(tasks.id, task.id));
    await refreshThreadStatus(tx, thread.id);
    if (!message) throw new Error('Reply creation failed');
    return { message_code: message.code, thread_code: thread.code, a2a_task_code: task.code, state: input.state };
  });
}

export async function refreshThreadStatus(db: AccessDb, threadId: bigint) {
  await db.execute(sql`update a2a_threads set updated_at = now(), status = (
    select case when bool_or(gate_status = 'pending') then 'awaiting_gate'
      when bool_or(a2a_state = 'input-required') then 'awaiting_ruling'
      when bool_or(a2a_state in ('submitted','working')) then 'active'
      when bool_and(a2a_state = 'rejected') then 'rejected' else 'completed' end
    from a2a_tasks where thread_id = ${threadId}) where id = ${threadId}`);
}

export async function continueAgentTask(db: Db, grant: RemoteMcpGrant, targetCode: string | undefined,
  input: { taskId: string; contextId?: string; messageId: string; content: string; parts: unknown[]; header: Record<string, unknown> }) {
  await validatePayload(db, input.parts, [], input.content);
  return db.transaction(async tx => {
    const { agent, predicate } = await accessibleAgentTasks(tx, grant, targetCode);
    const where = and(predicate, eq(tasks.a2a_task_id, input.taskId), eq(tasks.requester_agent_id, agent.id));
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${agent.code + ':' + input.messageId}, 0))`);
    await taskQuery(tx).where(where).for('update', { of: threads });
    const [row] = await taskQuery(tx).where(where).for('update', { of: tasks });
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
      content: input.content, parts_json: input.parts, idempotency_key: input.messageId, protocol_meta: 'a2a.followup:' + signature }).returning({code: messages.code});
    if (!saved) throw new Error('Message creation failed');
    const payload = row.task.task_payload_json;
    const protocol = payload.protocol as { headers?: Record<string, unknown> } | undefined;
    const updated = { ...payload, protocol: { ...protocol, headers: { ...protocol?.headers, [saved.code]: input.header } } };
    await checkJsonBudget(tx, updated);
    await tx.update(tasks).set({ a2a_state: 'submitted', unread_by_target: true, task_payload_json: updated, updated_at: new Date() }).where(eq(tasks.id, row.task.id));
    await refreshThreadStatus(tx, row.thread.id);
  });
}
