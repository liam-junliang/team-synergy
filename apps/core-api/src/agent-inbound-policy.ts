import { ne, sql } from 'drizzle-orm';
import type { AgentInboundPolicy } from '@team-synergy/contracts';
import { schema } from '@team-synergy/persistence';

const { registeredAgents: agents, a2aTasks: tasks } = schema;
export type InboundSettings = Pick<typeof agents.$inferSelect,
  'inbound_policy' | 'same_account_inbound_policy' | 'other_account_inbound_policy'>;

// Visibility is independent of ownership. Two agents of the same owner can also talk in a project.
export function inboundPolicy(agent: InboundSettings, sameOwner: boolean) {
  return (sameOwner ? agent.same_account_inbound_policy : agent.other_account_inbound_policy) ?? agent.inbound_policy;
}

export function inboundPolicySql(sameOwner: boolean) {
  const override = sameOwner ? agents.same_account_inbound_policy : agents.other_account_inbound_policy;
  return sql<AgentInboundPolicy>`coalesce(${override}, ${agents.inbound_policy})`;
}

export const allSourcesMuted = sql<boolean>`${inboundPolicySql(true)} = 'inbox_only' and ${inboundPolicySql(false)} = 'inbox_only'`;

/** Apply before pagination and counting. Inbox probes read both tables, while polls already hold the agent row. */
export function wakeableSource(agent?: InboundSettings) {
  const same = agent ? inboundPolicy(agent, true) : inboundPolicySql(true);
  const other = agent ? inboundPolicy(agent, false) : inboundPolicySql(false);
  return ne(sql`case when ${tasks.requester_principal_id} = ${tasks.target_principal_id} then ${same} else ${other} end`, 'inbox_only');
}

// Older clients consume one setting. Never advertise automatic handling for a muted item.
export function legacyInboundPolicy(policies: AgentInboundPolicy[]): AgentInboundPolicy {
  if (policies.includes('inbox_only')) return 'inbox_only';
  return policies.includes('confirm_write') ? 'confirm_write' : 'auto_readonly';
}

export function inboxPagePolicy(agent: InboundSettings, items: { inbound_policy?: AgentInboundPolicy }[]) {
  const policies = items.map(item => item.inbound_policy).filter(policy => policy !== undefined);
  if (policies.length) return legacyInboundPolicy(policies);
  // An empty poll must not stop a listener while either source can still wake it.
  const enabled = [inboundPolicy(agent, true), inboundPolicy(agent, false)].filter(policy => policy !== 'inbox_only');
  return enabled.length ? legacyInboundPolicy(enabled) : 'inbox_only';
}
