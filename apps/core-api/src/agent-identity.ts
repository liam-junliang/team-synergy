import { randomBytes } from 'node:crypto';
import { and, asc, count, eq, gt, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { activeProjectScope, generateToken, hashToken, projectRosterIds, resolveProjectAccess, resolveSessionToken } from '@team-synergy/application';
import {
  AGENT_HARNESS_KINDS, AGENT_ONLINE_HEARTBEAT_TTL_MS, AgentSessionScopeSchema, type AgentSessionScope,
  type CreateRegisteredAgentInput, type DeriveAgentSessionInput, type ProjectSharedAgentCard,
  type AgentHarnessKind, type AgentRuntime, type AgentWakeClient, type AgentWakeStatus, type RegisteredAgentSummary,
} from '@team-synergy/contracts';
import { DomainError, type ListProjectAgents } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import type { RemoteMcpGrant } from './remote-mcp-authorization.js';
import { executorAssignments, executorHeartbeat, rotateExecutorSession } from './agent-executors.js';
import { allSourcesMuted, inboundPolicy, legacyInboundPolicy, wakeableSource, type InboundSettings } from './agent-inbound-policy.js';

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

export async function ownedAgent(tx: AgentTx, ownerId: bigint, code: string, lock: 'share' | 'update' = 'share') {
  const [agent] = await tx.select({ id: agents.id, code: agents.code }).from(agents)
    .where(and(eq(agents.principal_id, ownerId), eq(agents.code, code), isNull(agents.revoked_at))).limit(1).for(lock);
  return agent;
}

export async function consentAgentActive(tx: AgentTx, ownerId: bigint, agentId: bigint | null) {
  if (agentId === null) return true;
  const [row] = await tx.select({ id: agents.id }).from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.principal_id, ownerId), isNull(agents.revoked_at))).limit(1).for('share');
  return !!row;
}

export async function insertAgent(tx: AgentTx, principalId: bigint, input: CreateRegisteredAgentInput, inboundToken?: string) {
  const handleKey = input.handle?.replace(/^@/, '').toLowerCase() ?? 'agent-' + randomBytes(6).toString('hex');
  const [row] = await tx.insert(agents).values({
    principal_id: principalId, handle: '@' + handleKey, handle_key: handleKey, display_name: input.display_name,
    persona: input.persona, agreements_json: input.agreements, portrait: input.portrait, wake_session_mode: input.wake_session_mode,
    description: input.description ?? '', harness_kind: input.harness_kind, default_profile: input.default_profile,
    inbound_policy: input.inbound_policy, skills_json: input.skills, endpoint_url: input.endpoint_url ?? null,
    same_account_inbound_policy: input.same_account_inbound_policy, other_account_inbound_policy: input.other_account_inbound_policy,
    inbound_token_hash: inboundToken ? hashToken(inboundToken) : null,
  }).onConflictDoNothing({ target: [agents.principal_id, agents.handle_key] }).returning({ id: agents.id, code: agents.code });
  return row;
}

const cardFields = {
  id: agents.id, ownerId: users.id, agent_code: agents.code, owner_user_code: users.code,
  owner_account: users.account, owner_display_name: users.display_name, handle: agents.handle,
  display_name: agents.display_name, description: agents.description, harness_kind: agents.harness_kind,
  default_profile: agents.default_profile, inbound_policy: agents.inbound_policy, skills: agents.skills_json,
  same_account_inbound_policy: agents.same_account_inbound_policy, other_account_inbound_policy: agents.other_account_inbound_policy,
  last_heartbeat_at: agents.last_heartbeat_at, revoked_at: agents.revoked_at,
};
type CardRow = Pick<typeof agents.$inferSelect, 'handle' | 'display_name' | 'description' | 'harness_kind' |
  'default_profile' | 'last_heartbeat_at' | 'revoked_at'> & InboundSettings & Pick<ProjectSharedAgentCard,
  'agent_code' | 'owner_user_code' | 'owner_account' | 'owner_display_name' | 'skills'>;
function card(row: CardRow) {
  return {
    agent_code: row.agent_code, owner_user_code: row.owner_user_code, owner_account: row.owner_account,
    owner_display_name: row.owner_display_name, handle: row.handle, display_name: row.display_name,
    description: row.description, harness_kind: row.harness_kind, default_profile: row.default_profile,
    skills: row.skills,
    last_heartbeat_at: row.last_heartbeat_at?.toISOString() ?? null,
    online: !row.revoked_at && !!row.last_heartbeat_at && row.last_heartbeat_at.getTime() > Date.now() - AGENT_ONLINE_HEARTBEAT_TTL_MS,
  };
}

// Keep the fleet badge and actual delivery in sync when a member loses project write access.
export function allowedInboxTask(allowTaskWrite: boolean, writableProjects: bigint[]) {
  const { a2aTasks: tasks, a2aThreads: threads } = schema;
  return and(inArray(tasks.gate_status, ['approved', 'not_required']),
    or(ne(tasks.task_kind, 'write_delegation'), allowTaskWrite ? or(eq(threads.visibility, 'private'), inArray(threads.project_id, writableProjects)) : undefined));
}

export async function listOwnedAgents(db: Store, principalCode: string, currentProject?: string, onlyCode?: string): Promise<RegisteredAgentSummary[]> {
  const rows = await db.select({
    ...cardFields, endpoint: agents.endpoint_url, created: agents.created_at, portrait: agents.portrait,
    wake_session_mode: agents.wake_session_mode,
    managed: currentProject ? sql<boolean>`exists (select 1 from agent_executors e join projects p on p.id = e.project_id
      where e.agent_id = ${agents.id} and p.code = ${currentProject} and e.released_at is null)` : sql<null>`null`,
    inbound: sql<boolean>`${agents.inbound_token_hash} is not null`,
    grants: sql<number>`(select count(*)::int from remote_mcp_grants g where g.agent_id = ${agents.id}
      and g.revoked_at is null and g.expires_at > now())`,
    // Keep diagnostic data in the owner-only aggregate. A tool call refreshes
    // presence but cannot renew a stale listener report or certify a reply.
    sessions: sql<{ active: number; clients: AgentWakeClient[] }>`(select jsonb_build_object('active', count(*)::int,
      'clients', coalesce(jsonb_agg(jsonb_build_object('harness_kind', s.harness_kind, 'status', s.wake_status,
        'last_heartbeat_at', s.last_heartbeat_at, 'last_auto_reply_at', s.last_auto_reply_at)
        order by s.wake_reported_at desc, s.id desc) filter (where s.executor_id is null and s.harness_kind is not null and s.wake_status is not null
          and s.wake_reported_at > now() - ${AGENT_ONLINE_HEARTBEAT_TTL_MS} * interval '1 millisecond'), '[]'::jsonb))
      from agent_derived_sessions s
      join devices d on d.id = s.device_id join device_sessions ds on ds.id = s.device_session_id
      where s.agent_id = ${agents.id} and s.revoked_at is null and s.expires_at > now()
      and d.revoked_at is null and ds.revoked_at is null and (ds.expires_at is null or ds.expires_at::timestamptz > now()))`,
  }).from(agents).innerJoin(users, eq(users.id, agents.principal_id)).where(and(activeUser, eq(users.code, principalCode),
    onlyCode ? eq(agents.code, onlyCode) : undefined)).orderBy(asc(agents.handle_key));
  const owner = rows[0]?.ownerId;
  if (owner === undefined) return [];
  const { visible, writable } = await activeProjectScope(db, owner);
  const activeIds = rows.filter(row => !row.revoked_at).map(row => row.id);
  const assignments = await executorAssignments(db, activeIds);
  // Aggregate each source first so multiple project shares cannot multiply the
  // inbox count. Keep the fleet at four reads, including the executor states.
  const shared = db.select({ agentId: bindings.agent_id,
    codes: sql<string[]>`jsonb_agg(${projects.code} order by ${projects.code})`.as('codes') }).from(bindings)
    .innerJoin(projects, eq(projects.id, bindings.project_id)).where(and(inArray(bindings.agent_id, activeIds),
      eq(bindings.enabled, true), inArray(bindings.project_id, visible)))
    .groupBy(bindings.agent_id).as('shared');
  const { a2aTasks: tasks, a2aThreads: threads } = schema;
  const unread = db.select({ id: tasks.target_agent_id, count: count().as('unread_count') }).from(tasks)
    .innerJoin(threads, eq(threads.id, tasks.thread_id)).leftJoin(bindings, and(eq(bindings.agent_id, tasks.target_agent_id),
      eq(bindings.project_id, threads.project_id))).where(and(eq(tasks.unread_by_target, true), inArray(tasks.target_agent_id, activeIds),
        allowedInboxTask(true, writable),
        or(and(eq(threads.visibility, 'private'), eq(threads.owner_principal_id, owner)),
          and(eq(threads.visibility, 'public'), inArray(threads.project_id, visible), eq(bindings.enabled, true)))))
    .groupBy(tasks.target_agent_id).as('unread');
  const totals = await db.select({ id: agents.id, codes: shared.codes, count: unread.count }).from(agents)
    .leftJoin(shared, eq(shared.agentId, agents.id)).leftJoin(unread, eq(unread.id, agents.id)).where(inArray(agents.id, activeIds));
  const byAgent = new Map(totals.map(entry => [entry.id, entry]));
  return rows.map(row => {
    const codes = byAgent.get(row.id)?.codes ?? [];
    const same = inboundPolicy(row, true), other = inboundPolicy(row, false);
    return { ...card(row), portrait: row.portrait, endpoint_url: row.endpoint, shared_project_codes: codes,
      wake_session_mode: row.wake_session_mode,
      inbound_policy: legacyInboundPolicy([same, other]), same_account_inbound_policy: same, other_account_inbound_policy: other,
      shared_in_current_project: currentProject !== undefined && codes.includes(currentProject),
      bound_grant_count: row.grants, active_session_count: row.sessions.active, unread_inbox_count: byAgent.get(row.id)?.count ?? 0,
      wake_clients: row.revoked_at ? [] : row.sessions.clients,
      ...(row.managed !== null && { executor_managed: row.managed }),
      executors: assignments.filter(route => route.agentId === row.id && visible.includes(route.projectId) &&
        (!currentProject || currentProject === route.summary.project_code)).map(route => route.summary),
      auth_summary: [row.inbound && 'Bearer', row.grants > 0 && 'MCP', row.sessions.active > 0 && 'CLI'].filter(Boolean).join(' · '),
      revoked_at: row.revoked_at?.toISOString() ?? null, created_at: row.created.toISOString() };
  });
}

export async function ownedAgentSummary(db: Store, principalCode: string, agentCode: string, projectCode?: string) {
  const [summary] = await listOwnedAgents(db, principalCode, projectCode, agentCode);
  if (!summary) throw new DomainError('agent_not_found', '未找到此分身');
  return summary;
}

export async function readAgentRuntime(tx: AgentTx, principalCode: string, agentCode: string, projectCode?: string): Promise<AgentRuntime> {
  const owner = await agentOwner(tx, principalCode);
  const [profile] = await tx.select({
    persona: agents.persona, agreements: agents.agreements_json, revision: agents.identity_revision, portrait: agents.portrait,
    sleep_model_enabled: agents.sleep_model_enabled, wake_session_mode: agents.wake_session_mode,
  }).from(agents).where(and(eq(agents.code, agentCode), eq(agents.principal_id, owner.id), isNull(agents.revoked_at))).limit(1);
  if (!profile) throw new DomainError('agent_not_found', '未找到可用的 Agent');
  if (projectCode) await agentProjectAccess(tx, { principalCode, projectCode: null, allowTaskWrite: false }, projectCode);
  const agent = await ownedAgentSummary(tx, principalCode, agentCode, projectCode);
  return {
    ...profile, agent_code: agentCode, handle: agent.handle, display_name: agent.display_name,
    skills: agent.skills, project_code: projectCode ?? null, project_bound: agent.shared_in_current_project,
    unread_inbox_count: agent.unread_inbox_count,
  };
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

// Historical text stays readable under its thread ACL. Only attach a live profile
// while the sender is still visible in that project or belongs to the private owner.
export function visibleInboxSender(projectId: bigint | null, ownerId: bigint) {
  const visible = projectId === null ? eq(agents.principal_id, ownerId) : sql`exists (
    select 1 from ${projects} join lateral (${projectRosterIds}) roster on roster.principal_id=${agents.principal_id}
    join ${bindings} on ${bindings.project_id}=${projects.id} and ${bindings.agent_id}=${agents.id}
    where ${projects.id}=${projectId} and ${bindings.enabled})`;
  return and(isNull(agents.revoked_at), visible, sql`exists (
    select 1 from ${users} where ${users.id}=${agents.principal_id} and ${activeUser})`);
}

export async function listProjectAgents(db: Db, grant: ProjectViewer, projectCode: string, page?: Pick<ListProjectAgents, 'cursor' | 'limit'>) {
  return db.transaction(async tx => {
    const { project } = await agentProjectAccess(tx, grant, projectCode);
    // Roster eligibility must precede the page boundary. A stale binding alone grants no visibility.
    const directory = (filter?: SQL) => tx.select({ ...cardFields, handleKey: agents.handle_key }).from(projects)
      .innerJoin(sql`lateral (${projectRosterIds}) roster`, sql`true`)
      .innerJoin(users, eq(users.id, sql`roster.principal_id`))
      .innerJoin(agents, eq(agents.principal_id, users.id))
      .innerJoin(bindings, and(eq(bindings.project_id, projects.id), eq(bindings.agent_id, agents.id)))
      .where(and(eq(projects.id, project.id), eq(bindings.enabled, true), activeUser, isNull(agents.revoked_at), filter));
    const [anchor] = page?.cursor ? await directory(eq(agents.code, page.cursor)) : [];
    if (page?.cursor && !anchor) throw new DomainError('validation_failed', '项目分身列表的游标已失效，请从第一页重新读取。');
    const query = directory(anchor ? or(gt(agents.handle_key, anchor.handleKey),
      and(eq(agents.handle_key, anchor.handleKey), gt(agents.id, anchor.id))) : undefined)
      .orderBy(asc(agents.handle_key), asc(agents.id));
    // Apply the default here, so stdio clients need not send a new argument to older services.
    const limit = page?.limit ?? 50;
    const rows = await (page ? query.limit(limit + 1) : query);
    const items: ProjectSharedAgentCard[] = [];
    let bytes = 128;
    for (const row of rows) {
      if (page && items.length >= limit) break;
      const item = { ...card(row), inbound_policy: inboundPolicy(row, row.owner_user_code === grant.principalCode),
        agent_card_url: '/api/a2a/agents/' + row.agent_code + '/agent-card.json' };
      if (page) {
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (items.length && bytes > 120_000) break;
      }
      items.push(item);
    }
    const hasMore = rows.length > items.length;
    return { agents: items, has_more: hasMore, next_cursor: hasMore ? items.at(-1)?.agent_code : undefined };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

// Keep "custom" unresolved so the owner's registration can supply the fallback label.
export function reportedHarnessKind(value: unknown) {
  return AGENT_HARNESS_KINDS.find(kind => kind !== 'custom' && value === kind) ?? null;
}

export function canAccessPrivateChat(grant: Pick<RemoteMcpGrant, 'projectCode' | 'credentialKind' | 'managedScope'>) {
  return grant.projectCode === null || (grant.credentialKind === 'derived' && grant.managedScope?.private_chat === true);
}

export async function resolveAgentDevice(tx: AgentTx, deviceToken: string) {
  const parent = await resolveSessionToken(tx, deviceToken);
  if (!parent || parent.device.client_type === 'web' || parent.user.must_change_password || parent.user.deleted_at || parent.user.pending_deletion)
    throw new DomainError('unauthorized', '需要有效的 CLI 设备凭据');
  return parent;
}

export async function deriveAgentSession(db: Db, deviceToken: string, input: DeriveAgentSessionInput) {
  return db.transaction(async tx => {
    const parent = await resolveAgentDevice(tx, deviceToken);
    const { scope } = input;
    // Managed hosts select a previously shared identity. Only legacy clients can register on first use.
    if (!scope) await insertAgent(tx, parent.user.id, {
      ...input, harness_kind: input.harness_kind ?? 'custom', display_name: input.display_name ?? input.handle, skills: [], inbound_policy: 'confirm_write',
    });
    const handleKey = input.handle.replace(/^@/, '').toLowerCase();
    const now = new Date();
    const [agent] = await tx.update(agents).set({ last_heartbeat_at: now }).where(and(eq(agents.principal_id, parent.user.id),
      eq(agents.handle_key, handleKey), scope ? eq(agents.code, scope.agent_code) : undefined, isNull(agents.revoked_at)))
      .returning({ id: agents.id, code: agents.code, handle: agents.handle, display_name: agents.display_name });
    if (!agent) throw new DomainError('access_denied', '分身身份不符或已撤销');
    if (scope) await agentProjectAccess(tx, { principalCode: parent.user.code, agentCode: agent.code,
      projectCode: scope.project_code, allowTaskWrite: false }, scope.project_code);
    const executorId = await rotateExecutorSession(tx, agent.id, parent.device.id, input);
    const token = 'tsp_agent_session_' + generateToken();
    const expires = new Date(now.getTime() + sessionLifetimeMs);
    const [session] = await tx.insert(sessions).values({ principal_id: parent.user.id, device_id: parent.device.id,
      device_session_id: parent.session.id, agent_id: agent.id, token_hash: hashToken(token), expires_at: expires,
      managed_scope: scope, executor_id: executorId, harness_kind: reportedHarnessKind(input.harness_kind), last_heartbeat_at: now }).returning({ code: sessions.code });
    if (!session) throw new Error('Agent session was not saved');
    return { session_code: session.code, session_token: token, expires_at: expires.toISOString(),
      ...(scope && { scope }),
      ...(executorId && { background_instance: input.background_instance }),
      capabilities: { automatic_only: !scope?.read_only, include_private: scope?.private_chat ?? true, wake_status: true },
      // Keep the owner's other projects and aggregate inbox outside managed sessions.
      agent: scope ? { agent_code: agent.code, handle: agent.handle, display_name: agent.display_name }
        : await ownedAgentSummary(tx, parent.user.code, agent.code) };
  });
}

export type NativeCredential = 'derived' | 'inbound';
export type InboxProbe = 'idle' | 'inbox_only' | 'pending';

/** Credential verification and periodic probes must always apply the same activation and expiry rules. */
function nativeCredentials(db: Store, kind: NativeCredential, hashes: string[], probe = false) {
  const tasks = schema.a2aTasks;
  const selection = probe ? db.select({
    agentCode: agents.code, hash: kind === 'derived' ? sessions.token_hash : agents.inbound_token_hash,
    inbox: sql<InboxProbe>`CASE
      WHEN ${allSourcesMuted} THEN 'inbox_only'
      WHEN EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.target_agent_id} = ${agents.id} AND ${tasks.unread_by_target} AND ${wakeableSource()}) THEN 'pending'
      ELSE 'idle' END`,
  }) : db.select({
    agentCode: agents.code, agentProfile: agents.default_profile, principalCode: users.code,
    scope: kind === 'derived' ? sessions.managed_scope : sql<AgentSessionScope | null>`null`,
    backgroundExecutor: kind === 'derived' ? sql<boolean>`${sessions.executor_id} is not null` : sql<boolean>`false`,
    harnessKind: kind === 'derived' ? sessions.harness_kind : sql<AgentHarnessKind | null>`null`,
    connectionCode: kind === 'derived' ? sessions.code : agents.code,
  });
  if (kind === 'derived') {
    return selection.from(sessions)
      .innerJoin(agents, and(eq(agents.id, sessions.agent_id), eq(agents.principal_id, sessions.principal_id)))
      .innerJoin(users, eq(users.id, sessions.principal_id))
      .innerJoin(devices, and(eq(devices.id, sessions.device_id), eq(devices.principal_id, users.id)))
      .innerJoin(deviceSessions, and(eq(deviceSessions.id, sessions.device_session_id), eq(deviceSessions.device_id, devices.id)))
      .where(and(inArray(sessions.token_hash, hashes), gt(sessions.expires_at, sql`clock_timestamp()`), isNull(sessions.revoked_at),
        isNull(deviceSessions.revoked_at), isNull(devices.revoked_at), isNull(agents.revoked_at), activeUser,
        or(isNull(deviceSessions.expires_at), sql`${deviceSessions.expires_at}::timestamptz > clock_timestamp()`)));
  }
  return selection.from(agents).innerJoin(users, eq(users.id, agents.principal_id))
    .where(and(inArray(agents.inbound_token_hash, hashes), activeUser, isNull(agents.revoked_at)));
}

/** An empty inbox and a current credential must be established by the same statement.
 * A possible match requires the full per-project delivery checks before notifying anyone. */
export async function probeNativeInboxes(db: Db, kind: NativeCredential, hashes: string[]) {
  const rows = await nativeCredentials(db, kind, hashes, true);
  const result = new Map<string, { agentCode: string; inbox: InboxProbe }>();
  for (const row of rows) if ('hash' in row && row.hash) result.set(row.hash, row);
  return result;
}

export async function resolveAgentCredential(db: Store, token: string): Promise<RemoteMcpGrant | null> {
  const credentialKind = /^tsp_agent_session_[a-f0-9]{64}$/.test(token) ? 'derived' : /^tsp_agent_[a-f0-9]{64}$/.test(token) ? 'inbound' : null;
  if (!credentialKind) return null;
  const [row] = await nativeCredentials(db, credentialKind, [hashToken(token)]).limit(1);
  if (!row || !('connectionCode' in row)) return null;
  const { scope, ...identity } = row;
  const grant: RemoteMcpGrant = { ...identity, credentialKind, projectCode: null, allowTaskWrite: true,
    allowPersonalMemory: false, allowWorkspaceWrite: false, allowPersonalPlugins: false };
  if (scope === null) return grant;
  const parsed = AgentSessionScopeSchema.safeParse(scope);
  if (!parsed.success || parsed.data.agent_code !== identity.agentCode || credentialKind !== 'derived') return null;
  grant.managedScope = parsed.data;
  grant.projectCode = parsed.data.project_code;
  // A disabled project, withdrawn share or lost membership also invalidates the optional private lane.
  try {
    const { role } = await agentProjectAccess(db, grant, grant.projectCode);
    grant.allowTaskWrite = !grant.backgroundExecutor && !parsed.data.read_only && role !== 'viewer';
  } catch (error) {
    if (error instanceof DomainError) return null;
    throw error;
  }
  return grant;
}

export async function heartbeatAgent(tx: AgentTx, grant: RemoteMcpGrant, code: string, token?: string, wakeStatus?: AgentWakeStatus) {
  if (grant.agentCode !== code) throw new DomainError('access_denied', '只能更新当前认证分身的心跳');
  const now = new Date();
  const [agent] = await tx.update(agents).set({ last_heartbeat_at: now }).from(users)
    .where(and(eq(agents.code, code), isNull(agents.revoked_at), eq(agents.principal_id, users.id),
      eq(users.code, grant.principalCode), activeUser))
    .returning({ id: agents.id, ownerId: agents.principal_id });
  if (!agent) {
    // Keep the account-specific error without an extra read on every successful heartbeat.
    await agentOwner(tx, grant.principalCode);
    throw new DomainError('unauthorized', '分身已撤销');
  }
  let expires: Date | undefined;
  if (grant.credentialKind === 'derived') {
    expires = new Date(now.getTime() + sessionLifetimeMs);
    const [updated] = await tx.update(sessions).set({ last_heartbeat_at: now, expires_at: expires,
      ...(wakeStatus && { wake_status: wakeStatus, wake_reported_at: now }) }).where(and(eq(sessions.agent_id, agent.id),
      eq(sessions.code, grant.connectionCode), eq(sessions.principal_id, agent.ownerId), token ? eq(sessions.token_hash, hashToken(token)) : undefined,
      isNull(sessions.revoked_at), gt(sessions.expires_at, sql`clock_timestamp()`))).returning({ id: sessions.id });
    if (!updated) throw new DomainError('unauthorized', '分身会话已过期');
  }
  return { agent_code: code, online: true, last_heartbeat_at: now.toISOString(), ...(expires ? { expires_at: expires.toISOString() } : {}),
    ...(token && await executorHeartbeat(tx, agent.id, grant)) };
}
