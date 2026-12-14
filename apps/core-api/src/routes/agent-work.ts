import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PublicCodeSchema } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { appendWork, forgetWork, listWork, readWork, type WorkActor } from '../agent-work.js';
import { sleepTopic } from '../agent-work-sleep.js';

const key = z.string().trim().min(1).max(160).refine(value => !/[\p{Cc}\p{Cs}]/u.test(value));
const clean = (value: string) => !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\r\n\t]/gu, ''));
const text = (max: number) => z.string().trim().min(1).max(max).refine(clean);
const entries = z.array(text(320)).max(12).default([]);
const input = z.strictObject({
  thread_key: key, event_key: key, title: text(120), project_code: PublicCodeSchema.optional(),
  host: key.pipe(z.string().max(64)).default('web'), summary: text(1200),
  activity_only: z.boolean().default(false),
  kind: z.enum(['note', 'progress', 'checkpoint', 'decision', 'failure', 'result', 'pause', 'complete', 'reopen']).default('progress'),
  occurred_at: z.iso.datetime({ offset: true }).refine(value => !value.startsWith('0000') && Date.parse(value) <= Date.now() + 300_000).optional(),
  completed: entries, pending: entries, artifacts: entries,
  next_step: z.string().trim().max(500).refine(clean).default(''),
}).refine(event => !event.activity_only || (event.kind === 'progress' && !event.completed.length && !event.pending.length && !event.next_step));

const scope = z.strictObject({
  project: PublicCodeSchema.optional(), scope: z.literal('personal').optional(), cursor: PublicCodeSchema.optional(),
  limit: z.string().regex(/^[1-9][0-9]{0,2}$/u).transform(Number).pipe(z.number().max(100)).optional(),
});
const timezone = z.string().max(80).regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/u).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}).default('UTC');
const listing = scope.extend({
  day: z.union([z.enum(['today', 'yesterday']), z.iso.date().refine(value => !value.startsWith('0000'))]).optional(),
  timezone,
});
const distinct = (query: { project?: string; scope?: 'personal' }) => !query.project || !query.scope;
const single = z.strictObject({ thread_code: PublicCodeSchema });
const base = '/agents/:agent_code/work';
const privateRoute = { logLevel: 'silent' as const, bodyLimit: 64 * 1024 };

async function respond<T>(request: FastifyRequest, reply: FastifyReply, run: (actor: WorkActor) => Promise<T>) {
  reply.header('Cache-Control', 'no-store');
  try {
    if (!request.principal || !['cookie', 'bearer'].includes(request.authKind ?? '') || request.passwordChangeRequired)
      throw new DomainError('unauthorized', '请先登录当前账号。');
    const { agent_code: agentCode } = z.object({ agent_code: PublicCodeSchema }).parse(request.params);
    return reply.send({ ok: true, data: await run({ agentCode, principalCode: request.principal }) });
  } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ ok: false, error: { code: 'invalid_request', message: '请检查工作主题、事件及时间范围。' } });
    if (!(error instanceof DomainError)) throw error;
    const status = error.code === 'unauthorized' ? 401 : error.code === 'agent_work_not_found' ? 404 :
      error.code === 'invalid_request' ? 400 : error.code.startsWith('agent_work_') ? 409 : 403;
    return reply.code(status).send({ ok: false, error: error.toJSON() });
  }
}

export function registerAgentWorkRoutes(app: FastifyInstance, db: Db) {
  app.get(base, privateRoute, (req, reply) => respond(req, reply, actor => listWork(db, actor, listing.refine(distinct).parse(req.query))));
  app.post(base + '/events', privateRoute, (req, reply) => respond(req, reply, actor => appendWork(db, actor, input.parse(req.body))));
  app.post(base + '/sleep', privateRoute, (req, reply) => respond(req, reply, actor => sleepTopic(db, actor, single.parse(req.body).thread_code)));
  app.get(base + '/:thread_code', privateRoute, (req, reply) => respond(req, reply, actor =>
    readWork(db, actor, single.strip().parse(req.params).thread_code, scope.refine(distinct).parse(req.query))));
  app.delete(base + '/:thread_code', privateRoute, (req, reply) => respond(req, reply, actor =>
    forgetWork(db, actor, single.strip().parse(req.params).thread_code)));
}
