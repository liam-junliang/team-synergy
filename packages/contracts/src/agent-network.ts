import { z } from 'zod';
import { PublicCodeSchema } from './schemas.js';
import { ExperienceOutcomeInput, ExperienceProposeInput } from './memory-experiences.js';
import type { EquippedSkill } from './agent-skills.js';

export const AGENT_PROFILES = ['general', 'planner', 'builder', 'verifier'] as const;
export type AgentProfile = (typeof AGENT_PROFILES)[number];
export const AgentProfileSchema = z.enum(AGENT_PROFILES);

export const AGENT_INBOUND_POLICIES = ['auto_readonly', 'confirm_write', 'inbox_only'] as const;
export type AgentInboundPolicy = (typeof AGENT_INBOUND_POLICIES)[number];
export const AgentInboundPolicySchema = z.enum(AGENT_INBOUND_POLICIES);

export const AGENT_HARNESS_KINDS = ['claudecode', 'codex', 'dsh', 'opencode', 'antigravity', 'remote_a2a', 'custom'] as const;
export type AgentHarnessKind = (typeof AGENT_HARNESS_KINDS)[number];
export const AgentHarnessKindSchema = z.enum(AGENT_HARNESS_KINDS);

export const AgentWakeSessionModeSchema = z.enum(['ephemeral', 'client']);
export type AgentWakeSessionMode = z.infer<typeof AgentWakeSessionModeSchema>;

export const AgentWakeStatusSchema = z.enum(['disabled', 'starting', 'listening', 'responding', 'manual',
  'unsupported', 'unavailable', 'model_required', 'limit_reached', 'stopped']);
export type AgentWakeStatus = z.infer<typeof AgentWakeStatusSchema>;
export interface AgentWakeClient {
  harness_kind: AgentHarnessKind;
  status: AgentWakeStatus;
  last_heartbeat_at: string;
  last_auto_reply_at: string | null;
}

export const AgentExecutorRoleSchema = z.enum(['fixed', 'preferred', 'backup']);
export type AgentExecutorRole = z.infer<typeof AgentExecutorRoleSchema>;
export type AgentExecutorState = 'ready' | 'standby' | 'paused';
export const AgentExecutorHarnessSchema = z.enum(['codex', 'claudecode', 'opencode', 'dsh', 'antigravity']);
const backgroundInstance = z.string().regex(/^[a-f0-9]{64}$/);
export const DisconnectAgentExecutorInputSchema = z.strictObject({
  project_code: PublicCodeSchema,
  instance_id: backgroundInstance,
  harness_kind: AgentExecutorHarnessSchema,
});
export const BindAgentExecutorInputSchema = DisconnectAgentExecutorInputSchema.extend({
  role: AgentExecutorRoleSchema.optional(),
  replace: z.boolean().optional(),
});
export const UpdateAgentExecutorInputSchema = z.strictObject({
  role: AgentExecutorRoleSchema.optional(),
  paused: z.boolean().optional(),
}).refine(input => input.role !== undefined || input.paused !== undefined);
export type BindAgentExecutorInput = z.infer<typeof BindAgentExecutorInputSchema>;
export type UpdateAgentExecutorInput = z.infer<typeof UpdateAgentExecutorInputSchema>;

/** Owner-only. Installation identity and derived session identifiers stay on the server. */
export interface AgentExecutorSummary {
  executor_code: string;
  project_code: string;
  harness_kind: AgentHarnessKind;
  role: AgentExecutorRole;
  paused: boolean;
  device_name: string;
  online: boolean;
  state: AgentExecutorState;
  status: AgentWakeStatus | null;
  last_heartbeat_at: string | null;
  last_auto_reply_at: string | null;
}

export const A2A_THREAD_VISIBILITIES = ['private', 'public'] as const;
export type A2AThreadVisibility = (typeof A2A_THREAD_VISIBILITIES)[number];
export const A2AThreadVisibilitySchema = z.enum(A2A_THREAD_VISIBILITIES);

export const A2A_TASK_KINDS = ['readonly_consult', 'write_delegation', 'upstream_drift', 'excerpt_publish'] as const;
export type A2ATaskKind = (typeof A2A_TASK_KINDS)[number];
export const A2ATaskKindSchema = z.enum(A2A_TASK_KINDS);

export const A2A_GATE_STATUSES = ['not_required', 'pending', 'approved', 'rejected'] as const;
export type A2AGateStatus = (typeof A2A_GATE_STATUSES)[number];
export const A2AGateStatusSchema = z.enum(A2A_GATE_STATUSES);

export const A2A_THREAD_STATUSES = [
  'active',
  'awaiting_gate',
  'awaiting_ruling',
  'completed',
  'rejected',
  'expired',
] as const;
export type A2AThreadStatus = (typeof A2A_THREAD_STATUSES)[number];
export const A2AThreadStatusSchema = z.enum(A2A_THREAD_STATUSES);

export const A2A_COLLAB_SCOPES = ['all', 'pending', 'public', 'private'] as const;
export type A2ACollabScope = (typeof A2A_COLLAB_SCOPES)[number];
export const A2ACollabScopeSchema = z.enum(A2A_COLLAB_SCOPES);
export const CollabThreadFiltersSchema = z.strictObject({
  scope: A2ACollabScopeSchema.optional(),
  project: PublicCodeSchema.optional(),
  task: PublicCodeSchema.optional(),
  q: z.string().trim().max(200).optional(),
});
export type CollabThreadFilters = z.infer<typeof CollabThreadFiltersSchema>;

export const A2A_ADOPT_TARGETS = ['proposal', 'evidence', 'experience'] as const;
export type A2AAdoptTarget = (typeof A2A_ADOPT_TARGETS)[number];
export const A2AAdoptTargetSchema = z.enum(A2A_ADOPT_TARGETS);

/** PostgreSQL JSON byte budget aligned with 0076_project_wiki_graph.sql (64 KiB). */
export const A2A_MAX_JSON_BYTES = 65_536;
/** Real heartbeat window: without an active heartbeat within 90s, presence reports offline. */
export const AGENT_ONLINE_HEARTBEAT_TTL_MS = 90_000;
/** Built-in collaboration plugin identifier. */
export const COLLAB_BUILTIN_PLUGIN_SLUG = 'team-synergy-collab';

export const AgentHandleSchema = z
  .string()
  .trim()
  .regex(/^@?[a-z0-9][a-z0-9._/-]{1,63}$/iu, 'Agent handle 格式无效');

export const AgentSkillTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[a-z0-9][a-z0-9._:-]{0,47}$/iu, '技能标签仅允许字母数字与 . _ : -');

const privatePersona = z.string().trim().max(1800).refine(value => !value.includes('\0'));
const privateAgreements = z.array(z.string().trim().min(1).max(240).refine(value => !value.includes('\0'))).max(12);
export const AGENT_PORTRAIT_COUNT = 8;
const portrait = z.number().int().min(0).max(AGENT_PORTRAIT_COUNT - 1).nullable().optional();

export const CreateRegisteredAgentInputSchema = z.strictObject({
  handle: AgentHandleSchema.optional(),
  display_name: z.string().trim().min(1).max(80),
  portrait,
  persona: privatePersona.optional(),
  agreements: privateAgreements.optional(),
  description: z.string().trim().max(500).optional(),
  harness_kind: AgentHarnessKindSchema.default('custom'),
  default_profile: AgentProfileSchema.default('general'),
  inbound_policy: AgentInboundPolicySchema.default('confirm_write'),
  same_account_inbound_policy: AgentInboundPolicySchema.optional(),
  other_account_inbound_policy: AgentInboundPolicySchema.optional(),
  wake_session_mode: AgentWakeSessionModeSchema.optional(),
  skills: z.array(AgentSkillTagSchema).max(20).default([]),
  endpoint_url: z.string().url().max(1024).nullable().optional(),
});
export type CreateRegisteredAgentInput = z.infer<typeof CreateRegisteredAgentInputSchema>;

export const UpdateRegisteredAgentInputSchema = z.strictObject({
  display_name: z.string().trim().min(1).max(80).optional(),
  portrait,
  persona: privatePersona.optional(),
  agreements: privateAgreements.optional(),
  sleep_model_enabled: z.boolean().optional(),
  base_revision: z.number().int().positive().max(2147483647).optional(),
  description: z.string().trim().max(500).optional(),
  harness_kind: AgentHarnessKindSchema.optional(),
  default_profile: AgentProfileSchema.optional(),
  inbound_policy: AgentInboundPolicySchema.optional(),
  same_account_inbound_policy: AgentInboundPolicySchema.optional(),
  other_account_inbound_policy: AgentInboundPolicySchema.optional(),
  wake_session_mode: AgentWakeSessionModeSchema.optional(),
  skills: z.array(AgentSkillTagSchema).max(20).optional(),
  endpoint_url: z.string().url().max(1024).nullable().optional(),
  revoked: z.boolean().optional(),
});
export type UpdateRegisteredAgentInput = z.infer<typeof UpdateRegisteredAgentInputSchema>;

/** Previous owner-authored profile only. Never restore access settings from history. */
export interface AgentIdentityRevision {
  revision: number;
  display_name: string;
  portrait: number | null;
  persona: string;
  agreements: string[];
  skills: string[];
  archived_at: string;
}

/** Owner-only working context. Never include private fields in a shared AgentCard. */
export interface AgentRuntime {
  agent_code: string;
  handle: string;
  display_name: string;
  portrait?: number | null;
  wake_session_mode?: AgentWakeSessionMode;
  revision: number;
  persona: string;
  agreements: string[];
  skills: string[];
  equipped_skills?: EquippedSkill[];
  project_code: string | null;
  project_bound: boolean;
  sleep_model_enabled: boolean;
  unread_inbox_count: number;
}

export interface RegisteredAgentSummary {
  agent_code: string;
  owner_user_code: string;
  owner_account: string;
  owner_display_name: string;
  handle: string;
  display_name: string;
  portrait?: number | null;
  wake_session_mode?: AgentWakeSessionMode;
  description: string;
  harness_kind: AgentHarnessKind;
  default_profile: AgentProfile;
  inbound_policy: AgentInboundPolicy;
  same_account_inbound_policy?: AgentInboundPolicy;
  other_account_inbound_policy?: AgentInboundPolicy;
  skills: string[];
  endpoint_url: string | null;
  online: boolean;
  last_heartbeat_at: string | null;
  unread_inbox_count: number;
  bound_grant_count: number;
  active_session_count: number;
  wake_clients?: AgentWakeClient[];
  executors?: AgentExecutorSummary[];
  executor_managed?: boolean;
  auth_summary: string;
  shared_project_codes: string[];
  shared_in_current_project: boolean;
  revoked_at: string | null;
  created_at: string;
}

export interface ProjectSharedAgentCard {
  agent_code: string;
  owner_user_code: string;
  owner_account: string;
  owner_display_name: string;
  handle: string;
  display_name: string;
  description: string;
  harness_kind: AgentHarnessKind;
  default_profile: AgentProfile;
  inbound_policy: AgentInboundPolicy;
  skills: string[];
  online: boolean;
  last_heartbeat_at: string | null;
  agent_card_url: string;
}

export const CollabCitationSchema = z.strictObject({
  source_citation: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(160),
  excerpt: z.string().trim().max(600).optional(),
});
export type CollabCitation = z.infer<typeof CollabCitationSchema>;

export interface CollabDelegationMeta {
  a2a_task_code: string;
  target_agent_code: string;
  target_agent_handle: string;
  target_owner_user_code: string;
  task_kind: A2ATaskKind;
  gate_status: A2AGateStatus;
  gate_note: string | null;
  gate_decided_at: string | null;
  can_viewer_decide_gate: boolean;
  /** The original target owner may decline even after the Agent loses authority to execute. */
  can_viewer_reject_gate?: boolean;
}

export interface CollabMessageItem {
  message_code: string;
  kind: 'agent_message' | 'system_event' | 'human_ruling' | 'human_note';
  sender_user_code: string | null;
  sender_display_name: string;
  sender_agent_code: string | null;
  sender_agent_handle: string | null;
  sender_harness_kind: AgentHarnessKind | null;
  sender_profile: AgentProfile | null;
  content: string;
  artifact_title: string | null;
  artifact_code: string | null;
  citations: CollabCitation[];
  delegation: CollabDelegationMeta | null;
  protocol_meta: string | null;
  base_snapshot: number | null;
  created_at: string;
}

export interface CollabTopologyNode {
  agent_code: string;
  /** The viewer's own choice. Other participants do not share their portraits. */
  portrait?: number | null;
  handle: string;
  display_name: string;
  owner_user_code: string;
  owner_display_name: string;
  online: boolean;
  profile: AgentProfile;
}

export interface CollabTopologyEdge {
  id: string;
  from_agent_code: string;
  to_agent_code: string;
  label: string;
  gate_status: A2AGateStatus;
}

export interface CollabThreadSummary {
  thread_code: string;
  a2a_context_id: string;
  visibility: A2AThreadVisibility;
  project_code: string | null;
  task_code: string | null;
  topic_code: string | null;
  title: string;
  status: A2AThreadStatus;
  owner_user_code: string;
  participants: string[];
  last_message_preview: string;
  message_count: number;
  pending_gate_count: number;
  same_principal_self_check: boolean;
  excerpt_published_thread_code: string | null;
  adopted_targets: A2AAdoptTarget[];
  base_snapshot: number | null;
  updated_at: string;
  created_at: string;
}

export interface CollabThreadDetail extends CollabThreadSummary {
  /** Only for a consultation issued from a public work session in this project. */
  collaboration_code?: string;
  messages: CollabMessageItem[];
  topology: {
    nodes: CollabTopologyNode[];
    edges: CollabTopologyEdge[];
  };
  linked_task: {
    task_code: string;
    title: string;
    status: string;
  } | null;
  linked_requirements: Array<{
    requirement_code: string;
    title: string;
  }>;
  can_viewer_ruling: boolean;
  can_viewer_publish_excerpt: boolean;
  can_viewer_adopt: boolean;
  can_viewer_propose_experience: boolean;
}

export interface TaskAgentCollabSummary {
  task_code: string;
  public_thread_count: number;
  message_count: number;
  pending_action_count: number;
  latest_thread_code: string | null;
  participants: string[];
}

export const ResolveDelegationGateInputSchema = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(500).optional(),
});
export type ResolveDelegationGateInput = z.infer<typeof ResolveDelegationGateInputSchema>;

export const CreateThreadRulingInputSchema = z.strictObject({
  kind: z.enum(['ruling', 'note']).default('ruling'),
  content: z.string().trim().min(1).max(4000),
});
export type CreateThreadRulingInput = z.infer<typeof CreateThreadRulingInputSchema>;

export const PublishPrivateExcerptInputSchema = z.strictObject({
  project_code: PublicCodeSchema,
  task_code: PublicCodeSchema.optional(),
  topic_code: PublicCodeSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  summary_markdown: z.string().trim().min(1).max(8000),
  citations: z.array(CollabCitationSchema).max(20).default([]),
});
export type PublishPrivateExcerptInput = z.infer<typeof PublishPrivateExcerptInputSchema>;

export const AdoptThreadConclusionInputSchema = z.strictObject({
  target: A2AAdoptTargetSchema,
  task_code: PublicCodeSchema.optional(),
  topic_code: PublicCodeSchema.optional(),
  summary: z.string().trim().min(1).max(4000),
  experience: ExperienceProposeInput.omit({ scope: true, eventId: true }).extend({
    appendTo: ExperienceOutcomeInput.pick({ experience: true, expectedRevision: true }).optional(),
  }).optional(),
}).refine(input => !input.experience || input.target === 'experience', { path: ['experience'] });
export type AdoptThreadConclusionInput = z.infer<typeof AdoptThreadConclusionInputSchema>;

export const AgentSessionScopeSchema = z.strictObject({
  agent_code: PublicCodeSchema,
  project_code: PublicCodeSchema,
  private_chat: z.boolean(),
  read_only: z.boolean(),
}).refine(scope => !scope.read_only || !scope.private_chat, { path: ['private_chat'] });
export type AgentSessionScope = z.infer<typeof AgentSessionScopeSchema>;

export const DeriveAgentSessionInputSchema = z.strictObject({
  handle: AgentHandleSchema,
  scope: AgentSessionScopeSchema.optional(),
  background_instance: backgroundInstance.optional(),
  display_name: z.string().trim().min(1).max(80).optional(),
  harness_kind: AgentHarnessKindSchema.optional(),
  default_profile: AgentProfileSchema.default('general'),
}).refine(input => !input.background_instance ||
  (input.scope && !input.scope.read_only && AgentExecutorHarnessSchema.safeParse(input.harness_kind).success),
{ path: ['background_instance'] });
export type DeriveAgentSessionInput = z.infer<typeof DeriveAgentSessionInputSchema>;
