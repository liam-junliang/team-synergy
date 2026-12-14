import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PublicCodeSchema } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { agentSkills, maxAgentSkills, readAgentSkill, type SkillOwner } from '../agent-skills.js';

const base = '/agents/:agent_code/skills';
const privateRoute = { logLevel: 'silent', bodyLimit: 16 * 1024 } as const;
const query = z.strictObject({ project: PublicCodeSchema.optional() });
const input = z.strictObject({
  base_revision: z.number().int().positive(),
  remove_unavailable: z.boolean().optional(),
  skills: z.array(z.strictObject({ code: PublicCodeSchema, revision: z.number().int().positive() })).max(maxAgentSkills)
    .refine(items => new Set(items.map(item => item.code)).size === items.length),
});

async function respond<T>(request: FastifyRequest, reply: FastifyReply, run: (owner: SkillOwner) => Promise<T>) {
  reply.header('Cache-Control', 'no-store');
  try {
    if (!request.principal || !['cookie', 'bearer'].includes(request.authKind ?? '') || request.passwordChangeRequired) {
      throw new DomainError('unauthorized', '请先登录当前账号。');
    }
    const { agent_code } = z.object({ agent_code: PublicCodeSchema }).parse(request.params);
    const { project } = query.parse(request.query);
    return reply.send({ ok: true, data: await run({ principalCode: request.principal, agentCode: agent_code, projectCode: project }) });
  } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ ok: false, error: { code: 'invalid_request', message: '请检查项目、技能编码和版本。' } });
    if (!(error instanceof DomainError)) throw error;
    const status = error.code === 'unauthorized' ? 401 : error.code === 'agent_revision_conflict' ? 409 :
      error.code === 'agent_not_found' || error.code === 'agent_skill_not_found' ? 404 : error.code === 'agent_skill_limit' ? 400 : 403;
    return reply.code(status).send({ ok: false, error: error.toJSON() });
  }
}

export function registerAgentSkillRoutes(app: FastifyInstance, db: Db) {
  app.get(base, privateRoute, (request, reply) => respond(request, reply, owner => agentSkills(db, owner)));
  app.put(base, privateRoute, (request, reply) => respond(request, reply, owner => agentSkills(db, owner, input.parse(request.body))));
  app.get<{ Params: { skill_code: string } }>(base + '/:skill_code', privateRoute, (request, reply) =>
    respond(request, reply, owner => readAgentSkill(db, owner, PublicCodeSchema.parse(request.params.skill_code))));
}
