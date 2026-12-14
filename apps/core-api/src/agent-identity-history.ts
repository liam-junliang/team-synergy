import { isDeepStrictEqual } from 'node:util';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentIdentityRevision, UpdateRegisteredAgentInput } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentOwner, ownedAgent, type AgentTx } from './agent-identity.js';

const { registeredAgents: agents, agentIdentityHistory: history } = schema;
const keepRevisions = 20;
const notFound = () => new DomainError('agent_not_found', '未找到可用的 Agent');
const scope = (ownerId: bigint, agentId: bigint) =>
  and(eq(history.principal_id, ownerId), eq(history.agent_id, agentId));

/** Hold the same agent lock through validation, archival and the caller's PATCH. */
export async function prepareIdentityUpdate(tx: AgentTx, ownerId: bigint, code: string, input: UpdateRegisteredAgentInput) {
  const { base_revision, persona, portrait, agreements, display_name, skills, sleep_model_enabled } = input;
  const privateEdit = persona !== undefined || portrait !== undefined || agreements !== undefined || sleep_model_enabled !== undefined;
  if (privateEdit && base_revision === undefined) throw new DomainError('validation_failed', '请先读取 Agent 的最新版本。');
  // Older clients can still edit just the public name and skill tags without a revision.
  if (base_revision === undefined && display_name === undefined && skills === undefined) return false;
  const [current] = await tx.select({
    id: agents.id, consent: agents.sleep_model_enabled,
    profile: {
      revision: agents.identity_revision, display_name: agents.display_name, persona: agents.persona,
      portrait: agents.portrait, agreements_json: agents.agreements_json, skills_json: agents.skills_json,
    },
  }).from(agents).where(and(eq(agents.code, code), eq(agents.principal_id, ownerId),
    base_revision === undefined ? undefined : isNull(agents.revoked_at))).limit(1).for('update');
  if (!current) throw notFound();
  const { profile } = current;
  if (base_revision !== undefined && profile.revision !== base_revision)
    throw new DomainError('agent_revision_conflict', '人格设置已被更新，请重新加载后再保存。');
  const changed = (display_name !== undefined && display_name !== profile.display_name) ||
    (persona !== undefined && persona !== profile.persona) || (portrait !== undefined && portrait !== profile.portrait) ||
    (agreements !== undefined && !isDeepStrictEqual(agreements, profile.agreements_json)) ||
    (skills !== undefined && !isDeepStrictEqual(skills, profile.skills_json));
  if (!changed) return sleep_model_enabled !== undefined && current.consent !== sleep_model_enabled;
  await tx.insert(history).values({ agent_id: current.id, principal_id: ownerId, ...profile });
  const expired = tx.select({ id: history.id }).from(history).where(scope(ownerId, current.id))
    .orderBy(desc(history.revision)).offset(keepRevisions);
  await tx.delete(history).where(inArray(history.id, expired));
  return true;
}

export async function readIdentityHistory(db: Db, principalCode: string, agentCode: string) {
  return db.transaction(async tx => {
    const owner = await agentOwner(tx, principalCode);
    const agent = await ownedAgent(tx, owner.id, agentCode);
    if (!agent) throw notFound();
    const rows = await tx.select({
      revision: history.revision, display_name: history.display_name, portrait: history.portrait,
      persona: history.persona, agreements: history.agreements_json, skills: history.skills_json, archived_at: history.archived_at,
    }).from(history).where(scope(owner.id, agent.id)).orderBy(desc(history.revision)).limit(keepRevisions);
    return { revisions: rows.map((row): AgentIdentityRevision => ({ ...row, archived_at: row.archived_at.toISOString() })) };
  });
}

export async function clearIdentityHistory(db: Db, principalCode: string, agentCode: string) {
  return db.transaction(async tx => {
    const owner = await agentOwner(tx, principalCode);
    // Revocation blocks reads but the owner may still erase the archived profiles.
    const [agent] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.code, agentCode), eq(agents.principal_id, owner.id))).limit(1).for('update');
    if (!agent) throw notFound();
    const result = await tx.delete(history).where(scope(owner.id, agent.id));
    return { deleted: result.rowCount ?? 0 };
  });
}
