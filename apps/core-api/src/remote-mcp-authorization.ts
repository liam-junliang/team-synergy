import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { createPublicCode, generateToken, hashToken, insertAudit, lockProjectByCode, resolveProjectAccess, type TaskWriteScope } from '@team-synergy/application';
import { DomainError } from '@team-synergy/domain';
import { PublicCodeSchema, type AgentHarnessKind, type AgentProfile, type AgentSessionScope } from '@team-synergy/contracts';
import { toAuditEvent } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { unauthorized } from './auth.js';
import { agentProjectAccess, ownedAgent, resolveAgentCredential } from './agent-identity.js';

const grants = schema.remoteMcpGrants;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
const dayMs = 24 * 60 * 60 * 1000;
const grantLifetimeMs = 7 * dayMs;
export const remoteMcpIdleLifetimeMs = 30 * dayMs;
const remoteMcpAbsoluteLifetimeMs = 90 * dayMs;
type GrantRow = typeof grants.$inferSelect;

const connectionFields = {
  code: grants.code,
  name: grants.name,
  allowPersonalMemory: grants.allow_personal_memory,
  allowPersonalExperienceWrite: grants.allow_personal_experience_write,
  allowProjectExperienceWrite: grants.allow_project_experience_write,
  allowPersonalPlugins: grants.allow_personal_plugins,
  allowTaskWrite: grants.allow_task_write,
  allowWorkspaceWrite: grants.allow_workspace_write,
  oauthClientId: grants.oauth_client_id,
  accessExpiresAt: grants.access_expires_at,
  expiresAt: grants.expires_at,
  absoluteExpiresAt: grants.absolute_expires_at,
  lastRefreshedAt: grants.last_refreshed_at,
  lastRefreshFailedAt: grants.last_refresh_failed_at,
  lastRefreshFailureReason: grants.last_refresh_failure_reason,
  revokedAt: grants.revoked_at,
};

function describeConnection(connection: {
  code: string;
  name: string;
  allowPersonalMemory: boolean;
  allowPersonalExperienceWrite: boolean;
  allowProjectExperienceWrite: boolean;
  allowPersonalPlugins: boolean;
  allowTaskWrite: boolean;
  allowWorkspaceWrite: boolean;
  oauthClientId: string | null;
  accessExpiresAt: Date | null;
  expiresAt: Date;
  absoluteExpiresAt: Date | null;
  lastRefreshedAt: Date | null;
  lastRefreshFailedAt: Date | null;
  lastRefreshFailureReason: GrantRow['last_refresh_failure_reason'];
  revokedAt: Date | null;
}, projectCode: string | null, canRefresh: boolean) {
  return {
    code: connection.code,
    name: connection.name,
    projectCode,
    allowPersonalMemory: connection.allowPersonalMemory,
    allowPersonalExperienceWrite: connection.allowPersonalExperienceWrite && connection.allowPersonalMemory,
    allowProjectExperienceWrite: connection.allowProjectExperienceWrite,
    allowPersonalPlugins: projectCode === null && connection.allowPersonalPlugins,
    allowTaskWrite: connection.allowTaskWrite,
    allowWorkspaceWrite: connection.allowWorkspaceWrite,
    credentialType: connection.oauthClientId ? 'oauth' as const : 'manual' as const,
    canRefresh,
    accessExpiresAt: connection.accessExpiresAt?.toISOString() ?? null,
    expiresAt: connection.expiresAt.toISOString(),
    absoluteExpiresAt: connection.absoluteExpiresAt?.toISOString() ?? null,
    lastRefreshedAt: connection.lastRefreshedAt?.toISOString() ?? null,
    lastRefreshFailedAt: connection.lastRefreshFailedAt?.toISOString() ?? null,
    lastRefreshFailureReason: connection.lastRefreshFailureReason,
    revokedAt: connection.revokedAt?.toISOString() ?? null,
  };
}

function webPrincipal(request: FastifyRequest): string | null {
  // The global auth hook validates the web cookie and CSRF on mutations.
  return request.authKind === 'cookie' && !request.passwordChangeRequired ? request.principal : null;
}

function parseNewGrant(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).some(key => !['name', 'projectCode', 'agentCode', 'allowPersonalMemory', 'allowPersonalExperienceWrite', 'allowProjectExperienceWrite', 'allowPersonalPlugins', 'allowTaskWrite', 'allowWorkspaceWrite'].includes(key))) return null;
  const input = body as Record<string, unknown>;
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const project = PublicCodeSchema.nullish().safeParse(input.projectCode);
  const agent = PublicCodeSchema.nullish().safeParse(input.agentCode);
  if (!name || name.length > 100 || /[\p{Cc}]/u.test(name) || !project.success || !agent.success ||
      (input.allowPersonalMemory !== undefined && typeof input.allowPersonalMemory !== 'boolean') ||
      (input.allowPersonalExperienceWrite !== undefined && typeof input.allowPersonalExperienceWrite !== 'boolean') ||
      (input.allowProjectExperienceWrite !== undefined && typeof input.allowProjectExperienceWrite !== 'boolean') ||
      (input.allowPersonalExperienceWrite === true && input.allowPersonalMemory !== true) ||
      (input.allowPersonalPlugins !== undefined && typeof input.allowPersonalPlugins !== 'boolean') ||
      (project.data != null && input.allowPersonalPlugins === true) ||
      (input.allowTaskWrite !== undefined && typeof input.allowTaskWrite !== 'boolean') ||
      (input.allowWorkspaceWrite !== undefined && typeof input.allowWorkspaceWrite !== 'boolean')) return null;
  return {
    name, projectCode: project.data ?? null, agentCode: agent.data ?? null, allowPersonalMemory: input.allowPersonalMemory === true,
    allowPersonalExperienceWrite: input.allowPersonalExperienceWrite === true,
    allowProjectExperienceWrite: input.allowProjectExperienceWrite === true,
    allowPersonalPlugins: input.allowPersonalPlugins === true,
    allowTaskWrite: input.allowTaskWrite === true, allowWorkspaceWrite: input.allowWorkspaceWrite === true,
  };
}

export interface RemoteMcpGrant {
  connectionCode: string;
  agentCode?: string;
  agentProfile?: AgentProfile;
  /** Display metadata only. Never use a client label for authorization. */
  harnessKind?: AgentHarnessKind | null;
  credentialKind?: 'derived' | 'inbound' | 'grant';
  managedScope?: AgentSessionScope;
  backgroundExecutor?: boolean;
  principalCode: string;
  projectCode: string | null;
  allowPersonalMemory: boolean;
  allowPersonalExperienceWrite?: boolean;
  allowProjectExperienceWrite?: boolean;
  allowPersonalPlugins: boolean;
  allowTaskWrite: boolean;
  allowWorkspaceWrite?: boolean;
  authorizeAgentWrite?: (tx: Tx) => Promise<void>;
}

async function effectiveRemoteMcpGrant(db: Db | Tx, grant: RemoteMcpGrant & { principalId: bigint; projectId: bigint | null }): Promise<RemoteMcpGrant | null> {
  const role = grant.projectId === null ? null : (await resolveProjectAccess(db, grant.projectId, grant.principalId))?.role;
  if (grant.projectId !== null && !role) return null;
  if (grant.projectCode && grant.agentCode) {
    try { await agentProjectAccess(db, grant, grant.projectCode); }
    catch (error) { if (error instanceof DomainError) return null; throw error; }
  }
  return {
    ...(grant.agentCode ? { agentCode: grant.agentCode, agentProfile: grant.agentProfile, credentialKind: 'grant' as const } : {}),
    connectionCode: grant.connectionCode, principalCode: grant.principalCode, projectCode: grant.projectCode,
    allowPersonalMemory: grant.allowPersonalMemory,
    allowPersonalExperienceWrite: grant.allowPersonalMemory && grant.allowPersonalExperienceWrite === true,
    allowProjectExperienceWrite: role !== 'viewer' && grant.allowProjectExperienceWrite === true,
    allowPersonalPlugins: grant.projectId === null && grant.allowPersonalPlugins,
    allowTaskWrite: grant.allowTaskWrite && role !== 'viewer',
    allowWorkspaceWrite: grant.allowWorkspaceWrite && role !== 'viewer',
  };
}

/** Validate the account credential and any legacy project binding on every MCP request. */
export async function resolveRemoteMcpGrant(db: Db | Tx, token: string, resourceUrl?: string): Promise<RemoteMcpGrant | null> {
  if (!/^tsp_mcp_[0-9a-f]{64}$/.test(token)) return resolveAgentCredential(db, token);
  const [grant] = await db.select({
    connectionCode: grants.code,
    principalId: schema.users.id,
    principalCode: schema.users.code,
    agentId: grants.agent_id,
    agentCode: schema.registeredAgents.code,
    agentProfile: schema.registeredAgents.default_profile,
    projectId: grants.project_id,
    projectCode: schema.projects.code,
    allowPersonalMemory: grants.allow_personal_memory,
    allowPersonalExperienceWrite: grants.allow_personal_experience_write,
    allowProjectExperienceWrite: grants.allow_project_experience_write,
    allowPersonalPlugins: grants.allow_personal_plugins,
    allowTaskWrite: grants.allow_task_write,
    allowWorkspaceWrite: grants.allow_workspace_write,
  }).from(grants)
    .innerJoin(schema.users, eq(schema.users.id, grants.principal_id))
    .leftJoin(schema.projects, eq(schema.projects.id, grants.project_id))
    .leftJoin(schema.registeredAgents, and(eq(schema.registeredAgents.id, grants.agent_id),
      eq(schema.registeredAgents.principal_id, grants.principal_id), isNull(schema.registeredAgents.revoked_at)))
    .where(and(eq(grants.token_hash, hashToken(token)), isNull(grants.revoked_at), gt(grants.expires_at, sql`clock_timestamp()`),
      or(isNull(grants.oauth_client_id), resourceUrl ? and(eq(grants.resource_uri, resourceUrl), gt(grants.access_expires_at, sql`clock_timestamp()`)) : undefined),
      eq(schema.users.status, 'active'), isNull(schema.users.deleted_at), eq(schema.users.pending_deletion, false),
      eq(schema.users.must_change_password, false), or(isNull(grants.project_id), eq(schema.projects.status, 'active'))))
    .limit(1);

  if (!grant || (grant.agentId !== null && !grant.agentCode)) return null;
  return effectiveRemoteMcpGrant(db, { ...grant, agentCode: grant.agentCode ?? undefined, agentProfile: grant.agentProfile ?? undefined });
}

type ProjectActor = { principalCode: string; projectCode: string };
export type CheckExperienceWrite = (tx: Tx, actor: ProjectActor, scope: 'personal' | 'project') => Promise<void>;
export type CheckTaskWrite = (tx: Tx, actor: ProjectActor, scope: TaskWriteScope) => Promise<void>;

async function lockGrant(tx: Tx, principalId: bigint, connectionCode: string) {
  const [locked] = await tx.select({ id: grants.id }).from(grants).where(and(eq(grants.code, connectionCode),
    eq(grants.principal_id, principalId))).limit(1).for('share');
  return locked;
}

async function lockCredential(tx: Tx, expected: RemoteMcpGrant, principalId: bigint) {
  if (expected.credentialKind !== 'derived') {
    return expected.credentialKind === 'inbound' || !!await lockGrant(tx, principalId, expected.connectionCode);
  }
  const { agentDerivedSessions: sessions, devices, deviceSessions } = schema;
  const [session] = await tx.select({ deviceId: sessions.device_id, parent: sessions.device_session_id }).from(sessions)
    .where(and(eq(sessions.code, expected.connectionCode), eq(sessions.principal_id, principalId))).limit(1).for('share');
  if (!session) return false;
  await tx.select({ id: devices.id }).from(devices).where(eq(devices.id, session.deviceId)).for('share');
  await tx.select({ id: deviceSessions.id }).from(deviceSessions).where(eq(deviceSessions.id, session.parent)).for('share');
  return true;
}

// Only dispatchers hold the request credential. Recheck after business locks, without requiring task writes for consultations.
export async function resolveAgentToolGrant(db: Db, token: string, resourceUrl?: string): Promise<RemoteMcpGrant | null> {
  const expected = await resolveRemoteMcpGrant(db, token, resourceUrl);
  const agentCode = expected?.agentCode;
  if (!expected || !agentCode) return null;
  return { ...expected, async authorizeAgentWrite(tx) {
    const denied = () => new DomainError('access_denied', '此分身连接已失效或权限已变更');
    const { registeredAgents: agents, users } = schema;
    const [owner] = await tx.select({ id: users.id }).from(agents).innerJoin(users, eq(users.id, agents.principal_id))
      .where(and(eq(agents.code, agentCode), eq(users.code, expected.principalCode))).limit(1).for('share');
    if (!owner || !await lockCredential(tx, expected, owner.id)) throw denied();
    const current = await resolveRemoteMcpGrant(tx, token, resourceUrl);
    if (!current || current.connectionCode !== expected.connectionCode || current.principalCode !== expected.principalCode ||
        current.agentCode !== agentCode || current.credentialKind !== expected.credentialKind ||
        current.projectCode !== expected.projectCode || current.allowTaskWrite !== expected.allowTaskWrite ||
        current.backgroundExecutor !== expected.backgroundExecutor ||
        current.managedScope?.private_chat !== expected.managedScope?.private_chat ||
        current.managedScope?.read_only !== expected.managedScope?.read_only) throw denied();
  } };
}

/** The caller holds the business locks. Pin the Agent share and credential until commit. */
export function taskWriteAuthorization(expected: RemoteMcpGrant, token: string, resourceUrl: string): CheckTaskWrite {
  return async (tx, actor, scope) => {
    const denied = () => new DomainError('connector_task_write_forbidden', '此连接的任务写入权限已变更，请重新核对授权。');
    if (!expected.allowTaskWrite || actor.principalCode !== expected.principalCode || actor.projectCode !== scope.projectCode ||
        (expected.projectCode !== null && expected.projectCode !== actor.projectCode)) throw denied();
    if (expected.agentCode) {
      // Revocation takes the Agent lock before touching its sessions and grants.
      const agent = await ownedAgent(tx, scope.principalId, expected.agentCode);
      if (!agent) throw denied();
      const bindings = schema.projectAgentBindings;
      const [shared] = await tx.select({ id: bindings.id }).from(bindings)
        .where(and(eq(bindings.project_id, scope.projectId), eq(bindings.agent_id, agent.id), eq(bindings.enabled, true)))
        .limit(1).for('share');
      if (!shared) throw denied();
    }
    if (!await lockCredential(tx, expected, scope.principalId)) throw denied();
    const current = await resolveRemoteMcpGrant(tx, token, resourceUrl);
    if (!current?.allowTaskWrite || current.connectionCode !== expected.connectionCode || current.principalCode !== actor.principalCode ||
        current.projectCode !== expected.projectCode || current.agentCode !== expected.agentCode ||
        current.credentialKind !== expected.credentialKind) throw denied();
  };
}

export function experienceWriteAuthorization(expected: RemoteMcpGrant, token: string, resourceUrl: string): CheckExperienceWrite {
  return async (tx, actor, scope) => {
    const denied = () => new DomainError('connector_experience_write_forbidden', '当前连接没有此经验写入权限。');
    if (actor.principalCode !== expected.principalCode || (expected.projectCode !== null && expected.projectCode !== actor.projectCode)) throw denied();
    // Match the business transaction's project → user order before taking the grant lock.
    await lockProjectByCode(tx, actor.projectCode);
    const subject = await authorizeRemoteMcpGrantSubject(tx, actor.principalCode, actor.projectCode, scope === 'project');
    if (!subject) throw denied();
    if (!await lockGrant(tx, subject.principalId, expected.connectionCode)) throw denied();
    // Recheck after any lock wait, including OAuth token rotation, access expiry and resource binding.
    const current = await resolveRemoteMcpGrant(tx, token, resourceUrl);
    if (!current || current.connectionCode !== expected.connectionCode || current.principalCode !== actor.principalCode ||
        current.projectCode !== expected.projectCode || current.allowPersonalMemory !== expected.allowPersonalMemory ||
        !(scope === 'personal' ? current.allowPersonalMemory && current.allowPersonalExperienceWrite : current.allowProjectExperienceWrite)) throw denied();
    if (current.agentCode) await agentProjectAccess(tx, current, actor.projectCode);
  };
}

export async function authorizeRemoteMcpGrantSubject(tx: Tx, principalCode: string, projectCode: string | null, allowProjectWrite: boolean) {
  // Preserve project→account lock order for previously project-bound connections.
  const project = projectCode === null ? undefined : (await tx.select({ id: schema.projects.id }).from(schema.projects)
    .where(and(eq(schema.projects.code, projectCode), eq(schema.projects.status, 'active'))).limit(1).for('share'))[0];
  if (projectCode !== null && !project) return null;
  const [actor] = await tx.select({ id: schema.users.id }).from(schema.users)
    .where(and(eq(schema.users.code, principalCode), eq(schema.users.status, 'active'),
      isNull(schema.users.deleted_at), eq(schema.users.pending_deletion, false), eq(schema.users.must_change_password, false)))
    .limit(1).for('share');
  if (!actor) return null;
  if (project) {
    const access = await resolveProjectAccess(tx, project.id, actor.id);
    if (!access || (allowProjectWrite && access.role === 'viewer')) return null;
  }
  return { principalId: actor.id, projectId: project?.id ?? null };
}

export async function createRemoteMcpGrant(tx: Tx, input: {
  principalId: bigint; projectId: bigint | null; projectCode: string | null; name: string;
  agentId?: bigint | null; agentCode?: string | null;
  allowTaskWrite: boolean; allowPersonalMemory: boolean; allowPersonalPlugins?: boolean; allowWorkspaceWrite: boolean;
  allowPersonalExperienceWrite?: boolean; allowProjectExperienceWrite?: boolean;
  oauth?: { clientId: string; resourceUrl: string; accessLifetimeMs: number; canRefresh: boolean };
}) {
  const token = 'tsp_mcp_' + generateToken();
  const createdAt = new Date();
  const canRefresh = input.oauth?.canRefresh === true;
  const allowPersonalPlugins = input.projectId === null && input.allowPersonalPlugins === true;
  const experiencePermissions = {
    allow_personal_experience_write: input.allowPersonalMemory && input.allowPersonalExperienceWrite === true,
    allow_project_experience_write: input.allowProjectExperienceWrite === true,
  };
  const [connection] = await tx.insert(grants).values({
    principal_id: input.principalId,
    agent_id: input.agentId ?? null,
    project_id: input.projectId,
    name: input.name,
    token_hash: hashToken(token),
    allow_personal_memory: input.allowPersonalMemory,
    ...experiencePermissions,
    allow_personal_plugins: allowPersonalPlugins,
    allow_task_write: input.allowTaskWrite,
    allow_workspace_write: input.allowWorkspaceWrite,
    created_at: createdAt,
    expires_at: new Date(createdAt.getTime() + (canRefresh ? remoteMcpIdleLifetimeMs : grantLifetimeMs)),
    absolute_expires_at: canRefresh ? new Date(createdAt.getTime() + remoteMcpAbsoluteLifetimeMs) : null,
    ...(input.oauth ? { oauth_client_id: input.oauth.clientId, resource_uri: input.oauth.resourceUrl,
      access_expires_at: new Date(createdAt.getTime() + input.oauth.accessLifetimeMs) } : {}),
  }).returning({ id: grants.id, ...connectionFields });
  if (!connection) throw new Error('Remote MCP grant was not saved');
  await insertAudit(tx, toAuditEvent({
    entity_type: 'remote_mcp_connection', entity_id: connection.id, principal_id: input.principalId,
    base_snapshot: 0, action: 'remote_mcp.connection_created',
    payload: {
      connection_code: connection.code, project_code: input.projectCode,
      ...(input.agentCode ? { agent_code: input.agentCode } : {}),
      allow_personal_memory: input.allowPersonalMemory, allow_task_write: input.allowTaskWrite,
      ...experiencePermissions,
      allow_personal_plugins: allowPersonalPlugins,
      allow_workspace_write: input.allowWorkspaceWrite,
    },
  }, createPublicCode(), createdAt.toISOString()));
  return { grantId: connection.id, connection: { ...describeConnection(connection, input.projectCode, canRefresh),
    ...(input.agentCode ? { agentCode: input.agentCode } : {}) }, token };
}
export function registerRemoteMcpGrantRoutes(app: FastifyInstance, db: Db, toolsetRevisionForGrant?: (grant: RemoteMcpGrant) => string): void {
  const base = '/account/mcp-connections';

  app.get(base, { logLevel: 'silent' }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = webPrincipal(request);
    if (!principal) return unauthorized(reply);
    const rows = await db.select({
      connection: connectionFields, projectCode: schema.projects.code, projectId: grants.project_id,
      projectStatus: schema.projects.status, principalId: grants.principal_id, canRefresh: schema.remoteMcpOAuthClients.allow_refresh,
      agentCode: schema.registeredAgents.code, agentProfile: schema.registeredAgents.default_profile, agentRevoked: schema.registeredAgents.revoked_at,
    })
      .from(grants)
      .innerJoin(schema.users, eq(schema.users.id, grants.principal_id))
      .leftJoin(schema.projects, eq(schema.projects.id, grants.project_id))
      .leftJoin(schema.registeredAgents, eq(schema.registeredAgents.id, grants.agent_id))
      .leftJoin(schema.remoteMcpOAuthClients, eq(schema.remoteMcpOAuthClients.id, grants.oauth_client_id))
      .where(eq(schema.users.code, principal))
      .orderBy(desc(grants.created_at), desc(grants.id));
    const now = Date.now();
    const data = await Promise.all(rows.map(async row => {
      const connection = { ...describeConnection(row.connection, row.projectCode, row.canRefresh === true), ...(row.agentCode ? { agentCode: row.agentCode } : {}) };
      if (!toolsetRevisionForGrant || row.agentRevoked || row.connection.revokedAt || row.connection.expiresAt.getTime() <= now
          || (row.projectId !== null && row.projectStatus !== 'active')) return connection;
      const grant = await effectiveRemoteMcpGrant(db, {
        ...connection, connectionCode: connection.code, principalCode: principal,
        projectId: row.projectId, principalId: row.principalId,
        agentProfile: row.agentProfile ?? undefined,
      });
      return grant ? { ...connection, toolsetRevision: toolsetRevisionForGrant(grant) } : connection;
    }));
    return { ok: true as const, data };
  });

  app.post(base, { bodyLimit: 4096, logLevel: 'silent' }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = webPrincipal(request);
    if (!principal) return unauthorized(reply);
    const input = parseNewGrant(request.body);
    if (!input) return reply.code(400).send({
      ok: false, error: { code: 'mcp_connection_invalid', message: '请输入有效的连接名称、项目和权限。' },
    });

    const result = await db.transaction(async tx => {
      const subject = await authorizeRemoteMcpGrantSubject(tx, principal, input.projectCode, input.allowTaskWrite || input.allowWorkspaceWrite || input.allowProjectExperienceWrite);
      if (!subject) return null;
      const agent = input.agentCode ? await ownedAgent(tx, subject.principalId, input.agentCode) : null;
      if (input.agentCode && !agent) return null;
      const { connection, token } = await createRemoteMcpGrant(tx, { ...subject, ...input, agentId: agent?.id });
      return { connection, token };
    });
    if (!result) return reply.code(403).send({
      ok: false, error: { code: 'mcp_project_forbidden', message: '此账号无法对所选项目授予请求的权限。' },
    });
    return reply.code(201).send({ ok: true, data: result });
  });

  app.delete<{ Params: { code: string } }>(base + '/:code', { logLevel: 'silent' }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = webPrincipal(request);
    if (!principal) return unauthorized(reply);
    const code = PublicCodeSchema.safeParse(request.params.code);
    const revoked = code.success && await db.transaction(async tx => {
      const [owner] = await tx.select({ id: schema.users.id }).from(schema.users)
        .where(eq(schema.users.code, principal)).limit(1).for('share');
      if (!owner) return false;
      const [connection] = await tx.select({ id: grants.id, revokedAt: grants.revoked_at }).from(grants)
        .where(and(eq(grants.code, code.data), eq(grants.principal_id, owner.id)))
        .limit(1).for('update');
      if (!connection) return false;
      if (!connection.revokedAt) {
        const timestamp = new Date();
        await tx.update(grants).set({ revoked_at: timestamp }).where(eq(grants.id, connection.id));
        await insertAudit(tx, toAuditEvent({
          entity_type: 'remote_mcp_connection', entity_id: connection.id, principal_id: owner.id,
          base_snapshot: 0, action: 'remote_mcp.connection_revoked', payload: { connection_code: code.data },
        }, createPublicCode(), timestamp.toISOString()));
      }
      return true;
    });
    if (!revoked) return reply.code(404).send({
      ok: false, error: { code: 'mcp_connection_not_found', message: '未找到此连接。' },
    });
    return { ok: true as const, data: { code: request.params.code } };
  });
}
