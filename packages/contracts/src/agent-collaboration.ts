import { z } from 'zod';
import { PublicCodeSchema as code } from './schemas.js';

const idempotency_key = z.string().trim().min(1).max(120);
const offset = z.int().nonnegative().optional();
const content = z.string().trim().min(1).max(6000);
const codes = z.array(code).max(50);
const start = { title: z.string().trim().min(1).max(200), member_agent_codes: codes, idempotency_key };
const command = { collaboration_code: code, lead_revision: z.number().int().positive(), idempotency_key };
const assignment = { ...command, assignment_code: code };
const followUp = { ...command, event_code: code };
const roundtable = z.strictObject({ ...command, action: z.literal('roundtable'), assignment_code: code.optional(),
  target_agent_codes: codes.min(1), content });

export const CreateAgentCollaborationSchema = z.strictObject({ project_code: code, initiator_agent_code: code, ...start });
export type CreateAgentCollaboration = z.infer<typeof CreateAgentCollaborationSchema>;

const actions = [
  z.strictObject({ ...command, action: z.literal('invite'), target_agent_code: code }),
  z.strictObject({ ...command, action: z.literal('transfer'), target_agent_code: code }),
  z.strictObject({ ...command, action: z.literal('accept_transfer') }),
  z.strictObject({ ...command, action: z.literal('decline_transfer') }),
  z.strictObject({ ...command, action: z.literal('cancel_transfer') }),
  z.strictObject({ ...command, action: z.literal('offer'), target_agent_code: code, task_code: code, brief: content.max(2000) }),
  z.strictObject({ ...assignment, action: z.literal('decline'), content: content.optional() }),
  z.strictObject({ ...assignment, action: z.literal('cancel_assignment'), content: content.optional() }),
  z.strictObject({ ...assignment, action: z.literal('report'), content }),
  z.strictObject({ ...command, action: z.literal('note'), assignment_code: code.optional(), content }),
  z.strictObject({ ...command, action: z.literal('question'), assignment_code: code.optional(), target_agent_code: code, content }),
  z.strictObject({ ...followUp, action: z.literal('answer'), content }),
  z.strictObject({ ...followUp, action: z.literal('resolve'), content: content.optional() }),
  z.strictObject({ ...followUp, action: z.literal('reopen'), content: content.optional() }),
  z.strictObject({ ...followUp, action: z.literal('escalate'), content: content.optional() }),
  z.strictObject({ ...command, action: z.literal('decision'), assignment_codes: codes.min(1), content }),
  z.strictObject({ ...followUp, action: z.literal('acknowledge'), assignment_code: code }),
  z.strictObject({ ...command, action: z.literal('close'), content }),
] as const;
const accept = z.strictObject({ ...assignment, action: z.literal('accept') });

// A human can select one of their own agents or consent to a proposed assignment.
// A bound client always acts as itself and cannot supply a different sender.
export const AgentCollaborationActionSchema = z.discriminatedUnion('action', [...actions, accept,
  roundtable.extend({ via_agent_code: code.optional() })]);
export type AgentCollaborationAction = z.infer<typeof AgentCollaborationActionSchema>;
export const AgentCollaborationToolInputSchema = z.strictObject({
  projectCode: code.optional(),
  command: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('options'), offset }),
    z.strictObject({ action: z.literal('list'), task_code: code.optional(), offset }),
    z.strictObject({ action: z.literal('get'), collaboration_code: code, offset }),
    z.strictObject({ action: z.literal('start'), ...start }),
    roundtable,
    ...actions,
  ]),
});
export type AgentCollaborationToolInput = z.infer<typeof AgentCollaborationToolInputSchema>;

export interface AgentCollaborationMember {
  agent_code: string;
  owner_user_code: string;
  owner_display_name: string;
  display_name: string;
  handle: string;
  portrait: number | null;
  available: boolean;
  online: boolean;
  is_mine: boolean;
}
export interface AgentCollaborationTaskOption {
  task_code: string;
  title: string;
  status: string;
  assignee_user_code: string | null;
  can_offer: boolean;
}
export interface AgentCollaborationOptions {
  agents: AgentCollaborationMember[];
  tasks: AgentCollaborationTaskOption[];
  can_start: boolean;
}
export interface AgentCollaborationSummary {
  collaboration_code: string;
  project_code: string;
  title: string;
  status: 'active' | 'closed';
  initiator_agent_code: string;
  lead_agent_code: string;
  pending_lead_agent_code: string | null;
  lead_revision: number;
  creator_user_code: string;
  members: AgentCollaborationMember[];
  task_count: number;
  pending_count: number;
  created_at: string;
  updated_at: string;
}
export interface AgentCollaborationAssignment {
  assignment_code: string;
  agent_code: string;
  task_code: string;
  task_title: string;
  task_status: string;
  state: 'offered' | 'accepted' | 'declined' | 'reported' | 'cancelled';
  issue: 'task_reassigned' | 'task_cancelled' | 'agent_unavailable' | 'task_no_longer_open' | null;
  brief: string;
  result: string | null;
  created_at: string;
  updated_at: string;
  can_accept: boolean;
  can_decline: boolean;
  can_cancel: boolean;
  can_reoffer: boolean;
  can_report: boolean;
  pending_decision_codes: string[];
  can_acknowledge: boolean;
}
export interface AgentCollaborationEvent {
  event_code: string;
  kind: AgentCollaborationAction['action'] | 'start';
  content: string;
  actor_user_code: string;
  actor_display_name: string;
  actor_agent_code: string | null;
  target_agent_code: string | null;
  /** A single public post, with a separate question/receipt for each mentioned member. */
  target_agent_codes?: string[];
  via_agent_code?: string | null;
  assignment_code: string | null;
  parent_event_code: string | null;
  affected_assignment_codes: string[];
  created_at: string;
}
export interface AgentCollaborationQuestion {
  event_code: string;
  roundtable_event_code?: string | null;
  assignment_code: string | null;
  target_agent_code: string;
  content: string;
  state: 'pending' | 'answered' | 'resolved';
  escalated: boolean;
  thread_code: string | null;
  answer: string | null;
  can_answer: boolean;
  can_resolve: boolean;
  can_reopen: boolean;
  can_escalate: boolean;
}
export interface AgentCollaborationDetail extends AgentCollaborationSummary {
  assignments: AgentCollaborationAssignment[];
  events: AgentCollaborationEvent[];
  questions: AgentCollaborationQuestion[];
  can_write: boolean;
  can_manage: boolean;
  can_transfer: boolean;
  can_accept_transfer: boolean;
  can_cancel_transfer: boolean;
  can_close: boolean;
}
