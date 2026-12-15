import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Artifact, Message, Role, Task, TaskState, type ListTasksRequest, type ListTasksResponse } from '@a2a-js/sdk';
import type { TaskStore } from '@a2a-js/sdk/server';
import { and, count, desc, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AccessDb } from '@team-synergy/application';
import { CollabCitationSchema } from '@team-synergy/contracts';
import { collaborationTools, DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { assertCollabCitations } from './agent-collab-citations.js';
import { agentProjectAccess } from './agent-identity.js';
import { accessibleAgentTasks, checkJsonBudget, checkTextBudget, lockAgentTask, refreshThreadStatus, sendAgentMessage, taskQuery } from './a2a-messaging.js';
import { appState, messageText, projectTask, protocolOf, taskMetadata, wireParts, wireStatus, type ProtocolData, type TaskRow } from './a2a-task-projection.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

const { a2aTasks: tasks, a2aThreads: threads, a2aMessages: messages } = schema;
const invalid = (message: string) => new DomainError('validation_failed', message);
const conflict = (message: string) => new DomainError('conflict', message);
const forbidden = () => new DomainError('forbidden', '当前身份无权更改此协作任务');
const terminal = ['completed', 'failed', 'canceled', 'rejected'];
const cursorSchema = z.tuple([z.string().datetime({ offset: true }), z.string().min(1).max(160)]);
type Agent = typeof schema.registeredAgents.$inferSelect;

function checkMessage(message: Message, task: Task, role: Role) {
  if (!message.messageId || message.messageId.length > 160 || !message.parts.length || message.role !== role ||
    (message.contextId && message.contextId !== task.contextId) || (message.taskId && message.taskId !== task.id)) {
    throw invalid('Message must belong to this task and its authenticated sender');
  }
}

function header(message: Message, row: TaskRow) {
  const { kind: _kind, citations: _citations, ...metadata } = taskMetadata(message.metadata, row);
  return { role: message.role, metadata, extensions: message.extensions, referenceTaskIds: message.referenceTaskIds };
}

function statusTime(task: Task) {
  if (!task.status?.timestamp) return new Date();
  const value = new Date(task.status.timestamp);
  if (!Number.isFinite(value.getTime())) throw invalid('Invalid task status timestamp');
  return value;
}

async function appendMessage(db: AccessDb, row: TaskRow, agent: Agent, task: Task, message: Message, role: Role,
  protocol: ProtocolData, harnessKind: RemoteMcpGrant['harnessKind']) {
  checkMessage(message, task, role);
  const content = messageText(message);
  const parts = wireParts(message);
  checkTextBudget(content);
  await checkJsonBudget(db, parts);
  const citations = z.array(CollabCitationSchema).max(20).parse(message.metadata?.citations ?? []);
  if (citations.length) {
    if (!row.projectCode) throw invalid('资料引用需要明确的项目范围');
    const [owner] = await db.select({ code: schema.users.code }).from(schema.users).where(eq(schema.users.id, agent.principal_id));
    if (!owner) throw forbidden();
    await assertCollabCitations(db, row.projectCode, owner.code, citations);
    await checkJsonBudget(db, citations);
  }
  const [saved] = await db.insert(messages).values({ thread_id: row.thread.id, a2a_task_id: row.task.id,
    kind: 'agent_message', sender_agent_id: agent.id, sender_principal_id: agent.principal_id, sender_profile: agent.default_profile,
    sender_harness_kind: harnessKind,
    idempotency_key: message.messageId, protocol_meta: role === Role.ROLE_AGENT ? 'a2a.reply' : null,
    content, parts_json: parts, citations_json: citations }).onConflictDoNothing().returning({ code: messages.code });
  if (!saved) throw conflict('Message ID is already in use');
  (protocol.headers ??= {})[saved.code] = header(message, row);
}

// Request-scoped, with all authority derived from the verified credential.
export class PgAgentTaskStore implements TaskStore {
  constructor(private readonly db: Db, private readonly grant: RemoteMcpGrant, private readonly target?: string) {}

  async load(taskId: string, historyLengthOrContext?: unknown): Promise<Task | undefined> {
    const length = typeof historyLengthOrContext === 'number' ? historyLengthOrContext : undefined;
    if (length !== undefined && (!Number.isSafeInteger(length) || length < 0)) throw invalid('Invalid history length');
    return this.db.transaction(async tx => {
      const { predicate } = await accessibleAgentTasks(tx, this.grant, this.target);
      const [row] = await taskQuery(tx).where(and(predicate, eq(tasks.a2a_task_id, taskId)));
      return row && projectTask(tx, row, length);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async list(params: ListTasksRequest): Promise<ListTasksResponse> {
    const pageSize = params.pageSize ?? 50;
    const length = params.historyLength ?? 0;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 || !Number.isSafeInteger(length) || length < 0) {
      throw invalid('Invalid list limits');
    }
    const state = params.status === undefined || params.status === TaskState.TASK_STATE_UNSPECIFIED ? undefined : appState(params.status);
    const after = params.statusTimestampAfter ? new Date(params.statusTimestampAfter) : undefined;
    if (after && !Number.isFinite(after.getTime())) throw invalid('Invalid timestamp filter');
    let cursor: [string, string] | undefined;
    if (params.pageToken) {
      try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(params.pageToken, 'base64url').toString('utf8'))); }
      catch { throw invalid('Invalid page token'); }
    }
    return this.db.transaction(async tx => {
      const { predicate } = await accessibleAgentTasks(tx, this.grant, this.target);
      const where = and(predicate, params.contextId ? eq(threads.a2a_context_id, params.contextId) : undefined,
        state ? eq(tasks.a2a_state, state) : undefined, after ? gte(tasks.updated_at, after) : undefined);
      // Preserve PostgreSQL's microseconds in the cursor across page requests.
      const page = cursor ? sql`(${tasks.updated_at}, ${tasks.a2a_task_id}) < (${cursor[0]}::timestamptz, ${cursor[1]})` : undefined;
      const rows = await taskQuery(tx).where(and(where, page)).orderBy(desc(tasks.updated_at), desc(tasks.a2a_task_id)).limit(pageSize + 1);
      const [total] = await tx.select({ size: count() }).from(tasks).innerJoin(threads, eq(threads.id, tasks.thread_id)).where(where);
      const items = rows.slice(0, pageSize);
      let nextPageToken = '';
      const last = items.at(-1)?.task;
      if (last && rows.length > pageSize) {
        const [exact] = await tx.select({ time: sql<string>`to_char(${tasks.updated_at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` })
          .from(tasks).where(eq(tasks.id, last.id));
        if (!exact) throw conflict('Task page has changed');
        nextPageToken = Buffer.from(JSON.stringify([exact.time, last.a2a_task_id])).toString('base64url');
      }
      const result = [];
      for (const row of items) result.push(await projectTask(tx, row, length, params.includeArtifacts === true));
      return { tasks: result, totalSize: total?.size ?? 0, pageSize, nextPageToken };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async save(input: Task): Promise<void> {
    if (this.grant.backgroundExecutor) throw forbidden();
    if (!input.id || input.id.length > 160 || !input.contextId || input.contextId.length > 160) throw invalid('Invalid task or context ID');
    const state = appState(input.status?.state);
    await this.db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'a2a-task:' + input.id}, 0))`);
      const initial = await accessibleAgentTasks(tx, this.grant, this.target);
      const locked = await lockAgentTask(tx, this.grant, and(initial.predicate, eq(tasks.a2a_task_id, input.id)));
      if (!locked) {
        const [taken] = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.a2a_task_id, input.id));
        if (taken || state !== 'submitted') throw new DomainError('not_found', 'Task not found');
        await this.create(tx, initial.agent, input);
        return;
      }
      const { agent, predicate } = await accessibleAgentTasks(tx, this.grant, this.target);
      const [row] = await taskQuery(tx).where(and(predicate, eq(tasks.id, locked.id)));
      if (!row || row.thread.a2a_context_id !== input.contextId) throw new DomainError('not_found', 'Task not found');
      if (state === 'canceled') {
        if (row.task.requester_agent_id !== agent.id) throw forbidden();
        if (row.task.a2a_state === 'canceled') return;
        if (terminal.includes(row.task.a2a_state)) throw conflict('Task is already terminal');
        await tx.update(tasks).set({ a2a_state: 'canceled', unread_by_target: false, automatic_retry_at: null, updated_at: new Date(),
          automatic_session_id: null, automatic_lease_until: null,
          gate_status: row.task.gate_status === 'pending' ? 'rejected' : row.task.gate_status }).where(eq(tasks.id, row.task.id));
        await tx.insert(messages).values({ thread_id: row.thread.id, a2a_task_id: row.task.id, kind: 'system_event', content: '协作请求已取消。' });
        await refreshThreadStatus(tx, row.thread.id);
        return;
      }
      const protocol = protocolOf(row);
      const hash = createHash('sha256').update(JSON.stringify(Task.toJSON(input))).digest('hex');
      if (state === 'submitted' && row.task.requester_agent_id === agent.id && protocol.initialHash === hash) return;
      if (row.task.target_agent_id !== agent.id || !['approved', 'not_required'].includes(row.task.gate_status)) throw forbidden();
      if (row.task.task_kind === 'write_delegation') {
        if (!this.grant.allowTaskWrite) throw forbidden();
        if (row.projectCode) await agentProjectAccess(tx, this.grant, row.projectCode, true);
      }
      if (row.task.a2a_state === state && protocol.saveHash === hash) return;
      if (terminal.includes(row.task.a2a_state) || (state === 'submitted' && row.task.a2a_state !== state)) throw conflict('Invalid task transition');
      const current = await projectTask(tx, row);
      const known = new Map(current.history.map(message => [message.messageId, message]));
      for (const message of input.history) {
        const existing = known.get(message.messageId);
        if (existing) {
          if (existing.role !== message.role || !isDeepStrictEqual(wireParts(message), wireParts(existing))) throw conflict('Stored messages are immutable');
        } else {
          await appendMessage(tx, row, agent, input, message, Role.ROLE_AGENT, protocol, this.grant.harnessKind);
          known.set(message.messageId, message);
        }
      }
      const artifacts = new Map((protocol.artifacts ?? []).map(value => [Artifact.fromJSON(value).artifactId, value]));
      const attached = new Map(current.artifacts.filter(a => !artifacts.has(a.artifactId)).map(a => [a.artifactId, a]));
      for (const artifact of input.artifacts) {
        if (!artifact.artifactId) throw invalid('Missing artifact ID');
        if (attached.has(artifact.artifactId)) {
          if (!isDeepStrictEqual(artifact, attached.get(artifact.artifactId))) throw conflict('Message artifacts are immutable');
        } else artifacts.set(artifact.artifactId, Artifact.toJSON(artifact));
      }
      protocol.artifacts = [...artifacts.values()];
      protocol.metadata = taskMetadata({ ...protocol.metadata, ...input.metadata });
      protocol.statusState = state;
      if (input.status?.message) checkMessage(input.status.message, input, Role.ROLE_AGENT);
      protocol.statusMessage = input.status?.message && wireStatus(input.status.message);
      protocol.saveHash = hash;
      const payload = { ...row.task.task_payload_json, protocol };
      await checkJsonBudget(tx, payload);
      await tx.update(tasks).set({ a2a_state: state, automatic_retry_at: null, automatic_session_id: null,
        automatic_lease_until: null, task_payload_json: payload, updated_at: statusTime(input) })
        .where(eq(tasks.id, row.task.id));
      await refreshThreadStatus(tx, row.thread.id);
    });
  }

  private async create(tx: AccessDb, agent: Agent, input: Task) {
    const meta = input.metadata ?? {};
    if (this.target && meta.target_agent_code && meta.target_agent_code !== this.target) throw forbidden();
    for (const message of input.history) checkMessage(message, input, Role.ROLE_USER);
    if (new Set(input.history.map(message => message.messageId)).size !== input.history.length) throw invalid('Duplicate message ID');
    const first = input.history[0];
    const statusMessage = input.status?.message;
    if (statusMessage) checkMessage(statusMessage, input, Role.ROLE_USER);
    const args = collaborationTools.send_agent_message.schema.parse({ target_agent_code: this.target ?? meta.target_agent_code,
      projectCode: meta.projectCode ?? meta.project_code, visibility: meta.visibility, task_kind: meta.task_kind, title: meta.title,
      task_code: meta.task_code, topic_code: meta.topic_code, content: first ? messageText(first) : '协作任务已创建。',
      idempotency_key: first?.messageId ?? input.id, citations: first?.metadata?.citations ?? [] });
    const protocol: ProtocolData = { metadata: taskMetadata(meta), artifacts: input.artifacts.map(a => Artifact.toJSON(a)), statusState: 'submitted',
      statusMessage: statusMessage && wireStatus(statusMessage), initialHash: createHash('sha256').update(JSON.stringify(Task.toJSON(input))).digest('hex') };
    const receipt = await sendAgentMessage(tx, this.grant, args, first && wireParts(first), { taskId: input.id, newContextId: input.contextId, payload: protocol });
    if (receipt.a2a_task_id !== input.id || receipt.context_id !== input.contextId) throw conflict('Task ID is already in use');
    const [row] = await taskQuery(tx).where(eq(tasks.a2a_task_id, input.id));
    if (!row) throw conflict('Could not save task');
    if (first) protocol.headers = { [receipt.message_code]: header(first, row) };
    else protocol.bootstrap = receipt.message_code;
    for (const message of input.history.slice(1)) await appendMessage(tx, row, agent, input, message, Role.ROLE_USER, protocol, this.grant.harnessKind);
    const payload = { ...row.task.task_payload_json, protocol };
    await checkJsonBudget(tx, payload);
    await tx.update(tasks).set({ task_payload_json: payload, updated_at: statusTime(input) }).where(eq(tasks.id, row.task.id));
  }
}
