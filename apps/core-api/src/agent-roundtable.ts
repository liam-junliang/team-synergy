import {
  ROUNDTABLE_CONTEXT_MAX_BYTES, type AgentCollaborationDetail as Session,
  type AgentCollaborationEvent as Event, type RoundtableContext,
} from '@team-synergy/contracts';
import type { AgentTx } from './agent-identity.js';
import { humanActor } from './agent-collab-read.js';
import { sessionByCode, sessionContext, unavailable } from './agent-collaboration-view.js';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

function mentions(event: Event) {
  return event.target_agent_codes ?? (event.kind === 'question' && event.target_agent_code ? [event.target_agent_code] : []);
}

// The timeline is authoritative. Never concatenate arbitrary A2A threads or follow references in prose.
// The caller still receives the current question in messages[], so omit its body from this snapshot.
function transcript(session: Session, questionCode: string): RoundtableContext {
  const names = new Map(session.members.filter(m => m.available).map(m => [m.agent_code, m.display_name]));
  const parents = new Map(session.questions.map(q => [q.event_code, q.roundtable_event_code ?? q.event_code]));
  const post = session.events.find(e => e.event_code === parents.get(questionCode));
  if (!post || (post.kind !== 'roundtable' && post.kind !== 'question')) unavailable();
  const speaker = (event: Event): RoundtableContext['asked_by'] => event.actor_agent_code
    ? { type: 'agent', agent_code: event.actor_agent_code, name: names.get(event.actor_agent_code) ?? null }
    : { type: 'human', agent_code: null, name: event.actor_display_name };
  const result: RoundtableContext = {
    collaboration_code: session.collaboration_code, question_event_code: questionCode, post_event_code: post.event_code,
    title: session.title, asked_by: speaker(post),
    mentions: mentions(post).map(agent_code => ({ agent_code, name: names.get(agent_code) ?? null })),
    messages: [], truncated: false,
  };
  // Keep a contiguous tail of whole public remarks. Bound the model input, not the stored history.
  let remaining = ROUNDTABLE_CONTEXT_MAX_BYTES - Buffer.byteLength(JSON.stringify(result));
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events[i];
    if (!event || event.event_code === post.event_code || !event.content || event.kind === 'start') continue;
    const message = {
      event_code: event.event_code, kind: event.kind, sender: speaker(event), content: event.content,
      created_at: new Date(event.created_at).toISOString(), mentions: mentions(event),
      reply_to: event.parent_event_code ? parents.get(event.parent_event_code) ?? event.parent_event_code : null,
    };
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (size > remaining) {
      result.truncated = true;
      break;
    }
    result.messages.push(message);
    remaining -= size;
  }
  result.messages.reverse();
  return result;
}

// Used only on a task-specific readback, inside its access-checked, repeatable-read transaction.
export async function roundtableContext(tx: AgentTx, grant: RemoteMcpGrant, project: string, code: string, question: string) {
  const ctx = await sessionContext(tx, await humanActor(tx, grant.principalCode), project, undefined, grant);
  const { detail } = await sessionByCode(ctx, code);
  if (!detail.members.some(m => m.is_mine && m.available)) unavailable();
  return transcript(detail, question);
}
