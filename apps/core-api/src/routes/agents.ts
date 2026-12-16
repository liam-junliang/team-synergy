import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { generateToken } from '@team-synergy/application';
import { AgentWakeStatusSchema, BindAgentExecutorInputSchema, CreateRegisteredAgentInputSchema, DeriveAgentSessionInputSchema,
  DisconnectAgentExecutorInputSchema, PublicCodeSchema, UpdateAgentExecutorInputSchema, UpdateRegisteredAgentInputSchema } from '@team-synergy/contracts';
import { collaborationTools, DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentOwner, agentProjectAccess, deriveAgentSession, heartbeatAgent, insertAgent, listOwnedAgents, listProjectAgents,
  ownedAgent, ownedAgentSummary, readAgentRuntime } from '../agent-identity.js';
import { clearIdentityHistory, prepareIdentityUpdate, readIdentityHistory } from '../agent-identity-history.js';
import { resolveEquippedSkills } from '../agent-skills.js';
import { resolveRemoteMcpGrant } from '../remote-mcp-authorization.js';
import { registerDeviceExecutor, releaseExecutorManagement, revokeExecutors, updateOwnerExecutor } from '../agent-executor-management.js';

const directoryQuery = collaborationTools.list_project_agents.schema.omit({ projectCode: true }).extend({
  limit: z.string().regex(/^\d+$/).transform(Number).optional().pipe(collaborationTools.list_project_agents.schema.shape.limit),
});

function human(request: FastifyRequest) {
  if (!request.principal || (request.authKind !== 'cookie' && request.authKind !== 'bearer') || request.passwordChangeRequired)
    throw new DomainError('unauthorized', '需要有效的账号会话');
  return request.principal;
}

function deviceToken(request: FastifyRequest) {
  if (request.authKind !== 'bearer' || !request.authDeviceToken) throw new DomainError('unauthorized', '需要已登录的 CLI 设备');
  return request.authDeviceToken;
}

async function response<T>(reply: FastifyReply, action: () => Promise<T>, success = 200) {
  reply.header('Cache-Control', 'no-store');
  try { return reply.code(success).send({ ok: true, data: await action() }); }
  catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ ok: false, error: { code: 'invalid_request', message: '请求参数无效' } });
    if (!(error instanceof DomainError)) throw error;
    const status = error.code === 'validation_failed' ? 400 : error.code === 'unauthorized' ? 401 : error.code === 'agent_not_found' ? 404 :
      ['agent_handle_conflict', 'agent_revision_conflict', 'agent_executor_conflict'].includes(error.code) ? 409 : 403;
    return reply.code(status).send({ ok: false, error: { code: error.code, message: error.message } });
  }
}

export function registerAgentRoutes(app: FastifyInstance, db: Db, resourceUrl?: string): void {
  const { registeredAgents: agents, projectAgentBindings: bindings, agentDerivedSessions: sessions, agentExecutors: executors } = schema;
  type AgentParams = { agent_code: string };
  type ExecutorParams = AgentParams & { executor_code: string };
  type ProjectParams = { project_code: string };
  app.get('/agents', (request, reply) => response(reply, async () => {
    const principal = human(request);
    const { project } = z.strictObject({ project: PublicCodeSchema.optional() }).parse(request.query);
    return listOwnedAgents(db, principal, project);
  }));
  app.get<{ Params: AgentParams }>('/agents/:agent_code/runtime', { logLevel: 'silent' }, (request, reply) => response(reply, async () => {
    const principal = human(request);
    const { project } = z.strictObject({ project: PublicCodeSchema.optional() }).parse(request.query);
    const code = PublicCodeSchema.parse(request.params.agent_code);
    return db.transaction(async tx => {
      const runtime = await readAgentRuntime(tx, principal, code, project);
      // CLI through 0.3.0 rejects the entire runtime for portraits outside 0–3.
      // Project the automatic choice for that client only, leaving the saved identity intact.
      const count = Number(request.headers['x-tsp-portrait-count']);
      const supported = Number.isSafeInteger(count) && count > 0 ? count : 4;
      if (request.authKind === 'bearer' && runtime.portrait != null && runtime.portrait >= supported) runtime.portrait = null;
      return { ...runtime, equipped_skills: await resolveEquippedSkills(tx, principal, code, project) };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }));
  app.get<{ Params: AgentParams }>('/agents/:agent_code/history', { logLevel: 'silent' }, (request, reply) => response(reply, async () => {
    return readIdentityHistory(db, human(request), PublicCodeSchema.parse(request.params.agent_code));
  }));
  app.delete<{ Params: AgentParams }>('/agents/:agent_code/history', { logLevel: 'silent' }, (request, reply) => response(reply, async () => {
    return clearIdentityHistory(db, human(request), PublicCodeSchema.parse(request.params.agent_code));
  }));
  app.post('/agents', { bodyLimit: 32 * 1024, logLevel: 'silent' }, (request, reply) => response(reply, async () => {
    const principal = human(request);
    const input = CreateRegisteredAgentInputSchema.parse(request.body);
    // The OAuth setup screen only needs the card. Older API callers expect a one-time A2A credential.
    const { issue_inbound_token } = z.object({ issue_inbound_token: z.enum(['true', 'false']).optional() }).parse(request.query);
    return db.transaction(async tx => {
      const owner = await agentOwner(tx, principal);
      const issueToken = issue_inbound_token === 'true' || (issue_inbound_token === undefined && input.handle !== undefined);
      const token = issueToken ? 'tsp_agent_' + generateToken() : undefined;
      const row = await insertAgent(tx, owner.id, input, token);
      if (!row) throw new DomainError('agent_handle_conflict', '此分身标识已使用，请换一个标识。');
      return { agent: await ownedAgentSummary(tx, principal, row.code), inbound_token: token };
    });
  }, 201));
  app.patch<{ Params: AgentParams }>('/agents/:agent_code', { bodyLimit: 32 * 1024, logLevel: 'silent' }, (request, reply) => response(reply, async () => {
    const principal = human(request);
    const code = PublicCodeSchema.parse(request.params.agent_code);
    const input = UpdateRegisteredAgentInputSchema.parse(request.body);
    const { revoked, skills, agreements, base_revision, ...fields } = input;
    return db.transaction(async tx => {
      const owner = await agentOwner(tx, principal);
      const owned = and(eq(agents.code, code), eq(agents.principal_id, owner.id));
      const revised = await prepareIdentityUpdate(tx, owner.id, code, { ...fields, skills, agreements, base_revision });
      const [saved] = await tx.update(agents).set({
        // The original single setting still updates both origins unless explicitly overridden.
        ...(fields.inbound_policy ? { same_account_inbound_policy: null, other_account_inbound_policy: null } : {}),
        ...fields, skills_json: skills, agreements_json: agreements, updated_at: new Date(),
        ...(revised ? { identity_revision: sql`${agents.identity_revision} + 1` } : {}),
        ...(revoked === undefined ? {} : { revoked_at: revoked ? sql`coalesce(${agents.revoked_at}, now())` : null }),
        ...(revoked ? { inbound_token_hash: null, webhook_secret_hash: null } : {}) })
        .where(owned).returning({ id: agents.id });
      if (!saved) throw new DomainError('agent_not_found', '未找到此分身');
      if (revoked) {
        const now = new Date();
        await revokeExecutors(tx, eq(executors.agent_id, saved.id));
        await tx.update(sessions).set({ revoked_at: now }).where(and(eq(sessions.agent_id, saved.id), isNull(sessions.revoked_at)));
        await tx.update(schema.remoteMcpGrants).set({ revoked_at: now }).where(and(eq(schema.remoteMcpGrants.agent_id, saved.id), isNull(schema.remoteMcpGrants.revoked_at)));
        await tx.delete(schema.remoteMcpOAuthRequests).where(eq(schema.remoteMcpOAuthRequests.agent_id, saved.id));
      }
      return ownedAgentSummary(tx, principal, code);
    });
  }));

  app.put<{ Params: AgentParams & ProjectParams }>('/projects/:project_code/agents/:agent_code/binding', (request, reply) => response(reply, async () => {
    const principal = human(request);
    const code = PublicCodeSchema.parse(request.params.agent_code);
    const projectCode = PublicCodeSchema.parse(request.params.project_code);
    const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(request.body);
    return db.transaction(async tx => {
      const { project } = await agentProjectAccess(tx, { principalCode: principal, projectCode: null, allowTaskWrite: false }, projectCode);
      const owner = await agentOwner(tx, principal);
      const agent = await ownedAgent(tx, owner.id, code, 'update');
      if (!agent) throw new DomainError('agent_not_found', '未找到此分身');
      await tx.insert(bindings).values({ project_id: project.id, agent_id: agent.id, enabled, created_by: owner.id })
        .onConflictDoUpdate({ target: [bindings.project_id, bindings.agent_id], set: { enabled, updated_at: new Date() } });
      if (!enabled) await revokeExecutors(tx, and(eq(executors.agent_id, agent.id), eq(executors.project_id, project.id)));
      return ownedAgentSummary(tx, principal, code, projectCode);
    });
  }));
  app.get<{ Params: ProjectParams; Querystring: Record<string, unknown> }>('/projects/:project_code/agents', (request, reply) => response(reply, async () => {
    const grant = request.agentGrant ?? { principalCode: human(request), projectCode: null, allowTaskWrite: false };
    // Keep the original array for clients that have not opted into pagination.
    const page = Object.keys(request.query).length ? directoryQuery.parse(request.query) : undefined;
    const result = await listProjectAgents(db, grant, PublicCodeSchema.parse(request.params.project_code), page);
    return page ? result : result.agents;
  }));
  const privateInput = { bodyLimit: 4096, logLevel: 'silent' } as const;
  app.post<{ Params: AgentParams }>('/agents/:agent_code/executors', privateInput, (request, reply) => response(reply, async () => {
    return registerDeviceExecutor(db, deviceToken(request), PublicCodeSchema.parse(request.params.agent_code),
      BindAgentExecutorInputSchema.parse(request.body), 'bind');
  }));
  app.post<{ Params: AgentParams }>('/agents/:agent_code/executors/disconnect', privateInput, (request, reply) => response(reply, async () => {
    return registerDeviceExecutor(db, deviceToken(request), PublicCodeSchema.parse(request.params.agent_code),
      DisconnectAgentExecutorInputSchema.parse(request.body), 'disconnect');
  }));
  app.post<{ Params: AgentParams }>('/agents/:agent_code/executors/release', privateInput, (request, reply) => response(reply, async () => {
    const principal = human(request);
    const { project_code } = z.strictObject({ project_code: PublicCodeSchema }).parse(request.body);
    return releaseExecutorManagement(db, principal, PublicCodeSchema.parse(request.params.agent_code), project_code);
  }));
  app.patch<{ Params: ExecutorParams }>('/agents/:agent_code/executors/:executor_code', privateInput, (request, reply) => response(reply, async () => {
    return updateOwnerExecutor(db, human(request), PublicCodeSchema.parse(request.params.agent_code),
      PublicCodeSchema.parse(request.params.executor_code), UpdateAgentExecutorInputSchema.parse(request.body));
  }));
  app.delete<{ Params: ExecutorParams }>('/agents/:agent_code/executors/:executor_code', privateInput, (request, reply) => response(reply, async () => {
    return updateOwnerExecutor(db, human(request), PublicCodeSchema.parse(request.params.agent_code),
      PublicCodeSchema.parse(request.params.executor_code));
  }));
  app.post('/agents/sessions/derive', privateInput, (request, reply) => response(reply, async () => {
    return deriveAgentSession(db, deviceToken(request), DeriveAgentSessionInputSchema.parse(request.body));
  }));
  app.post<{ Params: AgentParams }>('/agents/:agent_code/heartbeat', { bodyLimit: 1024 }, (request, reply) => response(reply, async () => {
    const code = PublicCodeSchema.parse(request.params.agent_code);
    const { wake_status } = z.strictObject({ wake_status: AgentWakeStatusSchema.optional() }).parse(request.body ?? {});
    const token = request.headers.authorization?.split(/\s+/)[1];
    if (!request.agentGrant?.agentCode || !token) throw new DomainError('unauthorized', '需要分身凭据');
    return db.transaction(async tx => {
      const grant = await resolveRemoteMcpGrant(tx, token, resourceUrl ?? request.agentResourceUrl ?? undefined);
      if (!grant?.agentCode) throw new DomainError('unauthorized', '需要有效分身凭据');
      return heartbeatAgent(tx, grant, code, token, wake_status);
    });
  }));
}
