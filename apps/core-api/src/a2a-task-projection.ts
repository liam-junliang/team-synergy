import { Message, Part, Task, TaskState } from '@a2a-js/sdk';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { listCurrentProjectMaterialCandidates, type AccessDb } from '@team-synergy/application';
import { DomainError } from '@team-synergy/domain';
import { schema } from '@team-synergy/persistence';
import type { taskQuery } from './a2a-messaging.js';

export type TaskRow = Awaited<ReturnType<typeof taskQuery>>[number];
export type State = TaskRow['task']['a2a_state'];
const states: Record<State, TaskState> = {
  submitted: TaskState.TASK_STATE_SUBMITTED, working: TaskState.TASK_STATE_WORKING,
  'input-required': TaskState.TASK_STATE_INPUT_REQUIRED, completed: TaskState.TASK_STATE_COMPLETED,
  failed: TaskState.TASK_STATE_FAILED, canceled: TaskState.TASK_STATE_CANCELED, rejected: TaskState.TASK_STATE_REJECTED,
};

export function appState(value: TaskState | undefined): State {
  for (const state of Object.keys(states) as State[]) if (states[state] === value) return state;
  throw new DomainError('validation_failed', 'Unsupported task state');
}

export type MessageHeader = Pick<Message, 'metadata' | 'extensions' | 'referenceTaskIds' | 'role'>;
export interface ProtocolData extends Record<string, unknown> {
  metadata?: Record<string, unknown>;
  artifacts?: unknown[];
  statusMessage?: unknown;
  statusState?: State;
  headers?: Record<string, MessageHeader>;
  initialMessage?: MessageHeader & { messageId: string };
  bootstrap?: string;
  initialHash?: string;
  saveHash?: string;
}
export const protocolOf = (row: TaskRow): ProtocolData => (row.task.task_payload_json.protocol ?? {}) as ProtocolData;

export function wireParts(message: Message) { return message.parts.map(part => Part.toJSON(part)); }
export function messageText(message: Message) {
  return message.parts.flatMap(part => part.content?.$case === 'text' ? [part.content.value] : []).join('\n') || JSON.stringify(wireParts(message));
}
export function taskMetadata(metadata: Task['metadata']): Record<string, unknown> {
  const { a2a_task_code: _task, thread_code: _thread, gate_status: _gate, ...custom } = metadata ?? {};
  return custom;
}

export async function projectTask(db: AccessDb, row: TaskRow, historyLength?: number, includeArtifacts = true): Promise<Task> {
  const { task, thread } = row;
  const protocol = protocolOf(row);
  const m = schema.a2aMessages;
  const scope = and(eq(m.thread_id, thread.id), or(eq(m.a2a_task_id, task.id),
    and(isNull(m.a2a_task_id), inArray(m.kind, ['human_note', 'human_ruling', 'system_event']))));
  const historyQuery = db.select().from(m).where(and(scope, protocol.bootstrap ? ne(m.code, protocol.bootstrap) : undefined)).orderBy(desc(m.id));
  const history = historyLength === 0 ? [] : (await (historyLength === undefined ? historyQuery : historyQuery.limit(historyLength))).reverse();
  const references = history.flatMap(message => message.citations_json as { source_citation: string }[]);
  const allowed = thread.project_id && references.length ? await listCurrentProjectMaterialCandidates(db, {
    projectId: thread.project_id, revisionCodes: [...new Set(references.map(ref => ref.source_citation))],
  }) : [];
  const allowedCodes = new Set(allowed.map(source => source.sourceCitation));
  const detached = includeArtifacts ? protocol.artifacts ?? [] : [];
  const attachments = includeArtifacts ? await db.select({ code: m.code, name: m.artifact_title, content: m.artifact_code })
    .from(m).where(and(scope, isNotNull(m.artifact_code))).orderBy(asc(m.id)) : [];
  return Task.fromJSON({
    id: task.a2a_task_id, contextId: thread.a2a_context_id,
    status: { state: states[task.a2a_state], timestamp: task.updated_at.toISOString(),
      message: protocol.statusState === task.a2a_state ? protocol.statusMessage : undefined },
    metadata: { ...protocol.metadata, a2a_task_code: task.code, thread_code: thread.code, gate_status: task.gate_status },
    history: history.map(message => {
      const initial = protocol.initialMessage;
      const header = protocol.headers?.[message.code] ?? (initial && message.sender_agent_id === task.requester_agent_id
        && message.idempotency_key === initial.messageId ? initial : undefined);
      return { ...header, messageId: message.idempotency_key ?? message.code, taskId: task.a2a_task_id, contextId: thread.a2a_context_id,
        role: header?.role ?? (message.sender_agent_id === task.target_agent_id || message.kind === 'system_event' ? 'ROLE_AGENT' : 'ROLE_USER'),
        parts: message.parts_json.length ? message.parts_json : [{ text: message.content }],
        metadata: { ...header?.metadata, kind: message.kind,
          citations: (message.citations_json as { source_citation: string }[]).filter(ref => allowedCodes.has(ref.source_citation)) } };
    }),
    artifacts: [...attachments.map(artifact => ({ artifactId: artifact.code, name: artifact.name ?? '', parts: [{ text: artifact.content }] })), ...detached],
  });
}
