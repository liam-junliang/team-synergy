import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AdoptThreadConclusionInputSchema, CollabThreadFiltersSchema, CreateThreadRulingInputSchema,
  AgentCollaborationActionSchema, CreateAgentCollaborationSchema, PublicCodeSchema,
  PublishPrivateExcerptInputSchema, ResolveDelegationGateInputSchema,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { unauthorized } from '../auth.js';
import { httpStatusForError } from '../error-status.js';
import { adoptConclusion, addRuling, decideGate, publishExcerpt } from '../agent-collab-governance.js';
import { writeSession } from '../agent-collaboration.js';
import { pendingSessionCount, sessionByCode, sessionContext, sessionList, sessionOptions } from '../agent-collaboration-view.js';
import { humanActor, listThreads, pendingThreadCount, projectAccess, taskCollabSummary, threadAccess, threadDetail, type Actor } from '../agent-collab-read.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type ThreadPath = { Params: { thread_code: string } };
const pendingQuery = CollabThreadFiltersSchema.pick({ project: true });
const sessionQuery = z.strictObject({ project: PublicCodeSchema });
const sessionListQuery = sessionQuery.extend({ task: PublicCodeSchema.optional() });
type SessionPath = { Params: { code: string } };

export function registerAgentCollabRoutes(app: FastifyInstance, db: Db) {
  async function run<T>(request: FastifyRequest, reply: FastifyReply, work: (tx: Tx, actor: Actor) => Promise<T>) {
    reply.header('Cache-Control', 'private, no-store');
    if ((request.authKind !== 'cookie' && request.authKind !== 'bearer') || !request.principal || request.agentGrant) return unauthorized(reply);
    const principal = request.principal;
    try {
      const data = await db.transaction(async tx => work(tx, await humanActor(tx, principal)),
        request.method === 'GET' ? { isolationLevel: 'repeatable read' } : undefined);
      return { ok: true, data };
    } catch (error) {
      if (error instanceof z.ZodError) return reply.code(422).send({ ok: false, error: { code: 'validation_failed', message: '协作参数无效' } });
      if (error instanceof DomainError) return reply.code(httpStatusForError(error.code)).send({ ok: false, error: error.toJSON() });
      throw error;
    }
  }
  app.get('/agent-collab/sessions/options', (request, reply) => run(request, reply, async (tx, actor) =>
    sessionOptions(await sessionContext(tx, actor, sessionQuery.parse(request.query).project))));
  app.get('/agent-collab/sessions', (request, reply) => run(request, reply, async (tx, actor) => {
    const { project, task } = sessionListQuery.parse(request.query);
    return sessionList(await sessionContext(tx, actor, project), task);
  }));
  app.get<SessionPath>('/agent-collab/sessions/:code', (request, reply) => run(request, reply, async (tx, actor) => {
    const ctx = await sessionContext(tx, actor, sessionQuery.parse(request.query).project);
    return (await sessionByCode(ctx, PublicCodeSchema.parse(request.params.code))).detail;
  }));
  app.post('/agent-collab/sessions', (request, reply) => run(request, reply, async (tx, actor) => {
    const { project_code, ...start } = CreateAgentCollaborationSchema.parse(request.body);
    const command = { action: 'start', ...start } as const;
    return writeSession(await sessionContext(tx, actor, project_code, command), command);
  }));
  app.post<SessionPath>('/agent-collab/sessions/:code/actions', (request, reply) => run(request, reply, async (tx, actor) => {
    const action = AgentCollaborationActionSchema.parse(request.body);
    if (action.collaboration_code !== request.params.code) throw new DomainError('validation_failed', '工作会话编号不一致');
    return writeSession(await sessionContext(tx, actor, sessionQuery.parse(request.query).project, action), action);
  }));
  app.get('/agent-collab/pending-count', (request, reply) => run(request, reply, async (tx, actor) => {
    const { project: code } = pendingQuery.parse(request.query);
    const project = code ? await projectAccess(tx, actor, code, 'read') : undefined;
    const threads = await pendingThreadCount(tx, actor, project);
    const count = project ? await pendingSessionCount(tx, actor, project) : 0;
    return count ? { ...threads, session_count: count } : threads;
  }));
  app.get('/agent-collab/threads', (request, reply) => run(request, reply, async (tx, actor) =>
    ({ threads: await listThreads(tx, actor, CollabThreadFiltersSchema.parse(request.query)) })));
  app.get<ThreadPath>('/agent-collab/threads/:thread_code', (request, reply) => run(request, reply, async (tx, actor) =>
    threadDetail(tx, actor, await threadAccess(tx, actor, request.params.thread_code))));
  app.post<{ Params: { message_code: string } }>('/agent-collab/messages/:message_code/gate', (request, reply) =>
    run(request, reply, (tx, actor) => decideGate(tx, actor, request.params.message_code, ResolveDelegationGateInputSchema.parse(request.body))));
  app.post<ThreadPath>('/agent-collab/threads/:thread_code/rulings', (request, reply) => run(request, reply, (tx, actor) =>
    addRuling(tx, actor, request.params.thread_code, CreateThreadRulingInputSchema.parse(request.body))));
  app.post<ThreadPath>('/agent-collab/threads/:thread_code/publish-excerpt', (request, reply) => run(request, reply, (tx, actor) =>
    publishExcerpt(tx, actor, request.params.thread_code, PublishPrivateExcerptInputSchema.parse(request.body))));
  app.post<ThreadPath>('/agent-collab/threads/:thread_code/adopt', (request, reply) => run(request, reply, (tx, actor) =>
    adoptConclusion(tx, actor, request.params.thread_code, AdoptThreadConclusionInputSchema.parse(request.body))));
  app.get<{ Params: { task_code: string } }>('/tasks/:task_code/agent-collab-summary', (request, reply) => run(request, reply, (tx, actor) =>
    taskCollabSummary(tx, actor, request.params.task_code)));
}
