import { AgentCard, A2A_PROTOCOL_VERSION, Task, TaskState, Message, Part, ListTasksRequest, ListTasksResponse } from '@a2a-js/sdk';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { visibleProjectIds } from '@team-synergy/application';
import { collaborationTools, DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { agentOwner, canAccessPrivateChat } from '../agent-identity.js';
import { activeAgent, agentProjectIds, checkTextBudget, continueAgentTask, sendAgentMessage } from '../a2a-messaging.js';
import { PgAgentTaskStore } from '../a2a-task-store.js';
import { requestMetadata } from '../a2a-task-projection.js';
import { httpStatusForError } from '../error-status.js';
import { collaborationCapabilities } from '../remote-mcp-tools.js';
import { unauthorized } from '../auth.js';

const rpc = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number(), z.null()]), method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}) });
const message = z.object({
  messageId: z.string().min(1).max(160), role: z.enum(['user', 'ROLE_USER']),
  contextId: z.string().min(1).max(160).optional(), taskId: z.string().min(1).max(160).optional(),
  parts: z.array(z.union([z.object({ text: z.string() }).passthrough(), z.object({ data: z.unknown().nonoptional() }).passthrough()])).min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
  referenceTaskIds: z.array(z.string()).optional(), extensions: z.array(z.string()).optional(),
});
const lookup = z.object({ id: z.string().min(1).max(160), historyLength: z.int().min(0).max(100).optional() });
const routing = collaborationTools.send_agent_message.schema.omit({ content: true, context_id: true, idempotency_key: true }).partial().strip();

function card(url: string, name: string, description: string, tags: string[]) {
  return AgentCard.toJSON(AgentCard.fromJSON({ name, description, version: '1.0.0',
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    capabilities: { streaming: false, pushNotifications: false }, defaultInputModes: ['text/plain', 'application/json'], defaultOutputModes: ['text/plain'],
    skills: [{ id: 'collaborate', name: '协作', description: '处理咨询与委派', tags }],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  }));
}

function externalUrl(request: FastifyRequest, path: string) {
  const origin = process.env.TSP_REMOTE_MCP_URL ?? request.protocol + '://' + request.host;
  return new URL(path, origin).href;
}

export function registerA2aRoutes(app: FastifyInstance, db: Db) {
  const base = '/api/a2a';
  for (const prefix of ['', '/api']) {
    app.get(prefix + '/.well-known/agent-card.json', request =>
      card(externalUrl(request, base), 'Team Synergy', '项目协作与个人 Agent 收件箱', ['consultation', 'delegation']));
    app.get<{ Params: { agent_code: string } }>(prefix + '/a2a/agents/:agent_code/agent-card.json', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      if (!request.principal || (!request.agentGrant && !['cookie', 'bearer'].includes(request.authKind ?? ''))) return unauthorized(reply);
      try {
        const principal = await agentOwner(db, request.principal);
        const target = await activeAgent(db, request.params.agent_code);
        const grant = request.agentGrant;
        if (target.principal_id !== principal.id || (grant && !canAccessPrivateChat(grant))) {
          const allowed = grant?.agentCode ? await agentProjectIds(db, await activeAgent(db, grant.agentCode, grant.principalCode), grant.projectCode) :
            await visibleProjectIds(db, principal.id, grant?.projectCode ?? undefined);
          if (!(await agentProjectIds(db, target)).some(id => allowed.includes(id))) throw new DomainError('forbidden', '名片不可见');
        }
        return card(externalUrl(request, base + '/agents/' + target.code), target.display_name, target.description, target.skills_json);
      } catch (error) {
        if (error instanceof DomainError) return reply.code(httpStatusForError(error.code)).send({ ok: false, error: error.toJSON() });
        throw error;
      }
    });
    for (const path of ['/a2a', '/a2a/agents/:agent_code']) {
      app.post<{ Params: { agent_code?: string } }>(prefix + path, async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        if (!request.agentGrant?.agentCode) return unauthorized(reply);
        const grant = { ...request.agentGrant, harnessKind: request.agentGrant.harnessKind ?? 'remote_a2a' as const };
        const parsed = rpc.safeParse(request.body);
        if (!parsed.success) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
        const { id, method, params } = parsed.data;
        const target = request.params.agent_code;
        const store = new PgAgentTaskStore(db, grant, target);
        try {
          checkTextBudget(JSON.stringify(params));
          let result: unknown;
          if (method === 'message/send' || method === 'SendMessage') {
            const input = message.parse(params.message);
            const { project_code, ...meta } = { ...z.record(z.string(), z.unknown()).optional().parse(params.metadata), ...input.metadata };
            if (target && meta.target_agent_code && meta.target_agent_code !== target) throw new DomainError('validation_failed', 'Target mismatch');
            if (Object.keys(meta).some(key => ['agent_code','agentCode','sender_agent_code','senderAgentCode','principal_id','principalCode','sender_principal_id'].includes(key))) {
              throw new DomainError('validation_failed', 'Sender identity comes from the credential');
            }
            const options = routing.parse(meta);
            const canonical = Message.fromJSON({ ...input, role: 'ROLE_USER' });
            const header = { messageId: input.messageId, role: canonical.role, metadata: requestMetadata(canonical.metadata),
              referenceTaskIds: canonical.referenceTaskIds, extensions: canonical.extensions };
            const text = input.parts.flatMap(part => typeof part.text === 'string' ? [part.text] : []).join('\n') || JSON.stringify(input.parts);
            const parts = canonical.parts.map(part => Part.toJSON(part));
            let taskId = input.taskId;
            if (taskId) {
              if (Object.keys(meta).some(key => key in routing.shape) || project_code !== undefined) throw new DomainError('validation_failed', 'Follow-up messages use their existing task routing');
              await continueAgentTask(db, grant, target, { taskId, messageId: input.messageId, contextId: input.contextId, content: text, parts, header });
            } else {
              const args = collaborationTools.send_agent_message.schema.parse({ ...options, projectCode: options.projectCode ?? project_code,
                target_agent_code: target ?? meta.target_agent_code, idempotency_key: input.messageId,
                context_id: input.contextId, content: text });
              const receipt = await sendAgentMessage(db, grant, args, parts, { payload: { initialMessage: header } });
              taskId = receipt.a2a_task_id;
            }
            const task = await store.load(taskId);
            if (!task) throw new DomainError('not_found', 'Task not found');
            result = method === 'SendMessage' ? { task: Task.toJSON(task) } : Task.toJSON(task);
          } else if (method === 'GetTask' || method === 'tasks/get' || method === 'CancelTask' || method === 'tasks/cancel') {
            const query = lookup.parse(params);
            let task = await store.load(query.id, query.historyLength);
            if (!task) throw new DomainError('not_found', 'Task not found');
            if (method === 'tasks/cancel' || method === 'CancelTask') {
              await store.save({ ...task, status: { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: undefined } });
              task = await store.load(query.id, query.historyLength);
            }
            if (!task) throw new DomainError('not_found', 'Task not found');
            result = Task.toJSON(task);
          } else if (method === 'ListTasks') {
            result = ListTasksResponse.toJSON(await store.list(ListTasksRequest.fromJSON(params)));
          } else {
            return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
          }
          return { jsonrpc: '2.0', id, result };
        } catch (error) {
          if (!(error instanceof DomainError) && !(error instanceof z.ZodError)) throw error;
          const code = error instanceof DomainError ? error.code : 'validation_failed';
          return { jsonrpc: '2.0', id, error: { code: code === 'not_found' ? -32001 : code === 'conflict' ? -32002 :
            code === 'validation_failed' ? -32602 : -32000, message: error.message, data: { code } } };
        }
      });
    }
  }
  app.post<{ Params: { name: string } }>('/agents/tools/:name', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!request.agentGrant?.agentCode) return unauthorized(reply);
    const tool = collaborationCapabilities(db, request.agentGrant).find(item => item.name === request.params.name);
    if (!tool) return reply.code(404).send({ ok: false, error: { code: 'not_found', message: '未知工具' } });
    try { return { ok: true, data: await tool.execute(request.body) }; }
    catch (error) {
      if (error instanceof DomainError) return reply.code(httpStatusForError(error.code)).send({ ok: false, error: error.toJSON() });
      throw error;
    }
  });
}
