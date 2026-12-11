import { and, asc, count, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { generateToken, hashToken, resolveProjectAccess, resolveSessionToken, visibleProjectIds } from '@team-synergy/application';
import {
  AGENT_ONLINE_HEARTBEAT_TTL_MS,
  type CreateRegisteredAgentInput, type DeriveAgentSessionInput, type ProjectSharedAgentCard,
  type RegisteredAgentSummary,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';

export type AgentTx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Store = Db | AgentTx;
const { registeredAgents: agents, projectAgentBindings: bindings, agentDerivedSessions: sessions,
  users, devices, deviceSessions, projects } = schema;
const sessionLifetimeMs = 2 * 60 * 60 * 1000;
const activeUser = and(eq(users.status, 'active'), isNull(users.deleted_at),
  eq(users.pending_deletion, false), eq(users.must_change_password, false));

export async function agentOwner(db: Store, principalCode: string) {
  const [owner] = await db.select({ id: users.id }).from(users)
    .where(and(eq(users.code, principalCode), activeUser)).limit(1);
  if (!owner) throw new DomainError('access_denied', '当前账号不可用');
  return owner;
}

export async function ownedAgent(tx: AgentTx, ownerId: bigint, code: string) {
  const [agent] = await tx.select({ id: agents.id, code: agents.code }).from(agents)
    .where(and(eq(agents.principal_id, ownerId), eq(agents.code, code), isNull(agents.revoked_at))).limit(1).for('share');
  return agent;
}

export async function consentAgentActive(tx: AgentTx, ownerId: bigint, agentId: bigint | null) {
  if (agentId === null) return true;
  const [row] = await tx.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.principal_id, ownerId), isNull(agents.revoked_at))).limit(1).for('share');
  return !!row;
}

export async function insertAgent(tx: AgentTx, principalId: bigint, input: CreateRegisteredAgentInput, inboundToken?: string) {
  const handleKey = input.handle.replace(/^@/, '').toLowerCase();
  const [row] = await tx.insert(agents).values({
    principal_id: principalId, handle: '@' + handleKey, handle_key: handleKey, display_name: input.display_name,
    description: input.description ?? '', harness_kind: input.harness_kind, default_profile: input.default_profile,
    inbound_policy: input.inbound_policy, skills_json: input.skills, endpoint_url: input.endpoint_url ?? null,
    inbound_token_hash: inboundToken ? hashToken(inboundToken) : null,
  }).onConflictDoNothing({ target: [agents.principal_id, agents.handle_key] }).returning({ id: agents.id, code: agents.code });
  return row;
}

const cardFields = {
  id: agents.id, ownerId: users.id, agent_code: agents.code, owner_user_code: users.code,
  owner_account: users.account, owner_display_name: users.display_name, handle: agents.handle,
  display_name: agents.display_name, description: agents.description, harness_kind: agents.harness_kind,
  default_profile: agents.default_profile, inbound_policy: agents.inbound_policy, skills: agents.skills_json,
  last_heartbeat_at: agents.last_heartbeat_at, revoked_at: agents.revoked_at,
};
type CardRow = Pick<typeof agents.$inferSelect, 'handle' | 'display_name' | 'description' | 'harness_kind' |
  'default_profile' | 'inbound_policy' | 'last_heartbeat_at' | 'revoked_at'> & Pick<ProjectSharedAgentCard,
  'agent_code' | 'owner_user_code' | 'owner_account' | 'owner_display_name' | 'skills'>;
function card(row: CardRow) {
  return {
    agent_code: row.agent_code, owner_user_code: row.owner_user_code, owner_account: row.owner_account,
    owner_display_name: row.owner_display_name, handle: row.handle, display_name: row.display_name,
    description: row.description, harness_kind: row.harness_kind, default_profile: row.default_profile,
    inbound_policy: row.inbound_policy, skills: row.skills,
    last_heartbeat_at: row.last_heartbeat_at?.toISOString() ?? null,
    online: !row.revoked_at && !!row.last_heartbeat_at && row.last_heartbeat_at.getTime() > Date.now() - AGENT_ONLINE_HEARTBEAT_TTL_MS,
  };
}

export async function listOwnedAgents(db: Store, principalCode: string, currentProject?: string, onlyCode?: string): Promise<RegisteredAgentSummary[]> {
  const rows = await db.select({
    ...cardFields, endpoint: agents.endpoint_url, created: agents.created_at,
    inbound: sql<boolean>`${agents.inbound_token_hash} is not null`,
    grants: sql<number>`(select count(*)::int from remote_mcp_grants g where g.agent_id = ${agents.id}
      and g.revoked_at is null and g.expires_at > now())`,
    sessions: sql<number>`(select count(*)::int from agent_derived_sessions s
      join devices d on d.id = s.device_id join device_sessions ds on ds.id = s.device_session_id
      where s.agent_id = ${agents.id} and s.revoked_at is null and s.expires_at > now()
      and d.revoked_at is null and ds.revoked_at is null and (ds.expires_at is null or ds.expires_at::timestamptz > now()))`,
  }).from(agents).innerJoin(users, eq(users.id, agents.principal_id)).where(and(activeUser, eq(users.code, principalCode),
    onlyCode ? eq(agents.code, onlyCode) : undefined)).orderBy(asc(agents.handle_key));
  const owner = rows[0]?.ownerId;
  if (owner === undefined) return [];
  const visible = await visibleProjectIds(db, owner);
  const activeIds = rows.filter(row => !row.revoked_at).map(row => row.id);
  const shared = await db.select({ agentId: bindings.agent_id, code: projects.code }).from(bindings)
    .innerJoin(projects, eq(projects.id, bindings.project_id)).where(and(inArray(bindings.agent_id, activeIds),
      eq(bindings.enabled, true), inArray(bindings.project_id, visible)))
    .orderBy(asc(projects.code));
  const { a2aTasks: tasks, a2aThreads: threads } = schema;
  const unread = await db.select({ id: tasks.target_agent_id, count: count() }).from(tasks)
    .innerJoin(threads, eq(threads.id, tasks.thread_id)).leftJoin(bindings, and(eq(bindings.agent_id, tasks.target_agent_id),
      eq(bindings.project_id, threads.project_id))).where(and(eq(tasks.unread_by_target, true), inArray(tasks.target_agent_id, activeIds),
        inArray(tasks.gate_status, ['approved', 'not_required']),
        or(and(eq(threads.visibility, 'private'), eq(threads.owner_principal_id, owner)),
          and(eq(threads.visibility, 'public'), inArray(threads.project_id, visible), eq(bindings.enabled, true)))))
    .groupBy(tasks.target_agent_id);
  return rows.map(row => {
    const codes = shared.flatMap(b => b.agentId === row.id ? [b.code] : []);
    return { ...card(row), endpoint_url: row.endpoint, shared_project_codes: codes,
      shared_in_current_project: currentProject !== undefined && codes.includes(currentProject),
      bound_grant_count: row.grants, active_session_count: row.sessions, unread_inbox_count: unread.find(entry => entry.id === row.id)?.count ?? 0,
      auth_summary: [row.inbound && 'Bearer', row.grants > 0 && 'MCP', row.sessions > 0 && 'CLI'].filter(Boolean).join(' · '),
      revoked_at: row.revoked_at?.toISOString() ?? null, created_at: row.created.toISOString() };
  });
}

export async function ownedAgentSummary(db: Store, principalCode: string, agentCode: string, projectCode?: string) {
  const [summary] = await listOwnedAgents(db, principalCode, projectCode, agentCode);
  if (!summary) throw new DomainError('agent_not_found', '未找到此分身');
  return summary;
}

type ProjectViewer = Pick<RemoteMcpGrant, 'principalCode' | 'projectCode' | 'agentCode' | 'allowTaskWrite'>;
export async function agentProjectAccess(db: Store, grant: ProjectViewer, projectCode: string, write = false) {
  const denied = () => new DomainError('project_forbidden', '当前身份无权访问该项目');
  if ((grant.projectCode !== null && grant.projectCode !== projectCode) || (write && !grant.allowTaskWrite)) throw denied();
  const [project] = await db.select().from(projects).where(and(eq(projects.code, projectCode), eq(projects.status, 'active'))).limit(1);
  const owner = await agentOwner(db, grant.principalCode);
  const access = project && await resolveProjectAccess(db, project.id, owner.id);
  if (!project || !access || (write && access.role === 'viewer')) throw denied();
  if (grant.agentCode) {
    const [bound] = await db.select({ id: agents.id }).from(agents).innerJoin(bindings, eq(bindings.agent_id, agents.id))
      .where(and(eq(agents.code, grant.agentCode), eq(agents.principal_id, owner.id), isNull(agents.revoked_at),
        eq(bindings.project_id, project.id), eq(bindings.enabled, true))).limit(1);
    if (!bound) throw denied();
  }
  return { project, role: access.role };
}

export async function listProjectAgents(db: Store, grant: ProjectViewer, projectCode: string): Promise<ProjectSharedAgentCard[]> {
  const { project } = await agentProjectAccess(db, grant, projectCode);
  const rows = await db.select(cardFields).from(bindings).innerJoin(agents, eq(agents.id, bindings.agent_id))
    .innerJoin(users, eq(users.id, agents.principal_id)).where(and(eq(bindings.project_id, project.id), eq(bindings.enabled, true),
      activeUser, isNull(agents.revoked_at))).orderBy(asc(agents.handle_key), asc(agents.id));
  const eligible = await Promise.all(rows.map(async row => await resolveProjectAccess(db, project.id, row.ownerId) ? row : null));
  return eligible.flatMap(row => row ? [{ ...card(row), agent_card_url: '/api/a2a/agents/' + row.agent_code + '/agent-card.json' }] : []);
}

export async function deriveAgentSession(db: Db, deviceToken: string, input: DeriveAgentSessionInput) {
  return db.transaction(async tx => {
    const parent = await resolveSessionToken(tx, deviceToken);
    if (!parent || parent.device.client_type === 'web' || parent.user.must_change_password || parent.user.deleted_at || parent.user.pending_deletion)
      throw new DomainError('unauthorized', '需要有效的 CLI 设备凭据');
    await insertAgent(tx, parent.user.id, {
      ...input, display_name: input.display_name ?? input.handle, skills: [], inbound_policy: 'confirm_write',
    });
    const handleKey = input.handle.replace(/^@/, '').toLowerCase();
    const now = new Date();
    const [agent] = await tx.update(agents).set({ last_heartbeat_at: now }).where(and(eq(agents.principal_id, parent.user.id),
      eq(agents.handle_key, handleKey), isNull(agents.revoked_at))).returning({ id: agents.id, code: agents.code });
    if (!agent) throw new DomainError('access_denied', '分身已撤销');
    const token = 'tsp_agent_session_' + generateToken();
    const expires = new Date(now.getTime() + sessionLifetimeMs);
    const [session] = await tx.insert(sessions).values({ principal_id: parent.user.id, device_id: parent.device.id,
      device_session_id: parent.session.id, agent_id: agent.id, token_hash: hashToken(token), expires_at: expires,
      last_heartbeat_at: now }).returning({ code: sessions.code });
    if (!session) throw new Error('Agent session was not saved');
    return { session_code: session.code, session_token: token, expires_at: expires.toISOString(), agent: await ownedAgentSummary(tx, parent.user.code, agent.code) };
  });
}

/** Resolve only an inbound agent key or a derived session, never a supplied agent name. */
export async function resolveAgentCredential(db: Store, token: string): Promise<RemoteMcpGrant | null> {
  const fields = { agentCode: agents.code, agentProfile: agents.default_profile, principalCode: users.code };
  let identity;
  if (/^tsp_agent_session_[a-f0-9]{64}$/.test(token)) {
    [identity] = await db.select({ ...fields, connectionCode: sessions.code }).from(sessions)
      .innerJoin(agents, and(eq(agents.id, sessions.agent_id), eq(agents.principal_id, sessions.principal_id)))
      .innerJoin(users, eq(users.id, sessions.principal_id))
      .innerJoin(devices, and(eq(devices.id, sessions.device_id), eq(devices.principal_id, users.id)))
      .innerJoin(deviceSessions, and(eq(deviceSessions.id, sessions.device_session_id), eq(deviceSessions.device_id, devices.id)))
      .where(and(eq(sessions.token_hash, hashToken(token)), gt(sessions.expires_at, sql`clock_timestamp()`), isNull(sessions.revoked_at),
        isNull(deviceSessions.revoked_at), isNull(devices.revoked_at), isNull(agents.revoked_at), activeUser,
        or(isNull(deviceSessions.expires_at), sql`${deviceSessions.expires_at}::timestamptz > clock_timestamp()`))).limit(1);
  } else if (/^tsp_agent_[a-f0-9]{64}$/.test(token)) {
    [identity] = await db.select({ ...fields, connectionCode: agents.code }).from(agents).innerJoin(users, eq(users.id, agents.principal_id))
      .where(and(eq(agents.inbound_token_hash, hashToken(token)), activeUser, isNull(agents.revoked_at))).limit(1);
  }
  if (!identity) return null;
  return { ...identity, credentialKind: token.startsWith('tsp_agent_session_') ? 'derived' : 'inbound',
    projectCode: null, allowTaskWrite: true, allowPersonalMemory: false, allowWorkspaceWrite: false, allowPersonalPlugins: false };
}

export async function heartbeatAgent(tx: AgentTx, grant: RemoteMcpGrant, code: string, token?: string) {
  if (grant.agentCode !== code) throw new DomainError('access_denied', '只能更新当前认证分身的心跳');
  const now = new Date();
  const owner = await agentOwner(tx, grant.principalCode);
  const [agent] = await tx.update(agents).set({ last_heartbeat_at: now })
    .where(and(eq(agents.code, code), eq(agents.principal_id, owner.id), isNull(agents.revoked_at))).returning({ id: agents.id });
  if (!agent) throw new DomainError('unauthorized', '分身已撤销');
  let expires: Date | undefined;
  if (grant.credentialKind === 'derived') {
    expires = new Date(now.getTime() + sessionLifetimeMs);
    const [updated] = await tx.update(sessions).set({ last_heartbeat_at: now, expires_at: expires }).where(and(eq(sessions.agent_id, agent.id),
      eq(sessions.code, grant.connectionCode), eq(sessions.principal_id, owner.id), token ? eq(sessions.token_hash, hashToken(token)) : undefined,
      isNull(sessions.revoked_at), gt(sessions.expires_at, sql`clock_timestamp()`))).returning({ id: sessions.id });
    if (!updated) throw new DomainError('unauthorized', '分身会话已过期');
  }
  return { agent_code: code, online: true, last_heartbeat_at: now.toISOString(), ...(expires ? { expires_at: expires.toISOString() } : {}) };
}
