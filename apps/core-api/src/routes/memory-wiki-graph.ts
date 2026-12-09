import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createProjectWikiGraphUseCases } from '@team-synergy/application';
import {
  CreateProjectWikiLinkInput,
  ProjectWikiGraphQueryInput,
  ProjectWikiNodeSourceInput,
  PublicCodeSchema,
  UpdateProjectWikiLinkInput,
} from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { hasAuthenticatedSession, unauthorized } from '../auth.js';
import { httpStatusForError } from '../error-status.js';

type ProjectRequest = FastifyRequest<{ Params: { projectCode: string } }>;
type LinkRequest = FastifyRequest<{ Params: { projectCode: string; linkCode: string } }>;

/**
 * PG-First Wiki Knowledge Graph routes.
 * Always mounted independently of Tencent Wiki / OpenViking / capture flags.
 */
export function registerMemoryWikiGraphRoutes(app: FastifyInstance, db: Db) {
  const wikiGraph = createProjectWikiGraphUseCases(db);
  const projectBase = '/projects/:projectCode/memory';

  async function handleProject(
    request: ProjectRequest,
    reply: FastifyReply,
    action: (actor: { principalCode: string; projectCode: string }) => Promise<unknown>,
  ) {
    reply.header('Cache-Control', 'no-store');
    if (!hasAuthenticatedSession(request) || !request.principal) return unauthorized(reply);
    try {
      const code = PublicCodeSchema.safeParse(request.params.projectCode);
      if (!code.success) throw new DomainError('invalid_request', '项目编码无效。');
      return { ok: true, data: await action({ principalCode: request.principal, projectCode: code.data }) };
    } catch (error) {
      if (error instanceof DomainError) {
        return reply.code(httpStatusForError(error.code)).send({ ok: false, error: error.toJSON() });
      }
      request.log.error('Wiki knowledge graph request failed');
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: '知识图谱请求失败。' } });
    }
  }

  app.get(projectBase + '/wiki-graph', { logLevel: 'silent' }, (request: ProjectRequest, reply) =>
    handleProject(request, reply, actor => wikiGraph.getProjectGraph(actor)));

  app.post(projectBase + '/wiki-graph/query', { bodyLimit: 8192, logLevel: 'silent' }, (request: ProjectRequest, reply) =>
    handleProject(request, reply, actor => {
      const input = ProjectWikiGraphQueryInput.safeParse(request.body ?? {});
      if (!input.success) throw new DomainError('wiki_graph_invalid', input.error.issues[0]?.message ?? '图谱查询参数无效。');
      return wikiGraph.queryProjectGraph({ ...actor, ...input.data });
    }));

  app.post(projectBase + '/wiki-graph/read-source', { bodyLimit: 4096, logLevel: 'silent' }, (request: ProjectRequest, reply) =>
    handleProject(request, reply, actor => {
      const input = ProjectWikiNodeSourceInput.safeParse(request.body ?? {});
      if (!input.success) throw new DomainError('wiki_graph_invalid', input.error.issues[0]?.message ?? '节点标识无效。');
      return wikiGraph.readNodeSource({ ...actor, ...input.data });
    }));

  app.post(projectBase + '/wiki-links', { bodyLimit: 8192, logLevel: 'silent' }, (request: ProjectRequest, reply) =>
    handleProject(request, reply, async actor => {
      const input = CreateProjectWikiLinkInput.safeParse(request.body ?? {});
      if (!input.success) throw new DomainError('wiki_link_invalid', input.error.issues[0]?.message ?? '人工关联边参数无效。');
      const created = await wikiGraph.createLink({ ...actor, ...input.data });
      reply.code(201);
      return created;
    }));

  app.patch(projectBase + '/wiki-links/:linkCode', { bodyLimit: 8192, logLevel: 'silent' }, (request: LinkRequest, reply) =>
    handleProject(request, reply, actor => {
      const linkCode = PublicCodeSchema.safeParse(request.params.linkCode);
      if (!linkCode.success) throw new DomainError('wiki_link_invalid', '关联边编码无效。');
      const input = UpdateProjectWikiLinkInput.safeParse(request.body ?? {});
      if (!input.success) throw new DomainError('wiki_link_invalid', input.error.issues[0]?.message ?? '更新参数无效。');
      return wikiGraph.updateLink({ ...actor, linkCode: linkCode.data, ...input.data });
    }));

  app.delete(projectBase + '/wiki-links/:linkCode', { logLevel: 'silent' }, (request: LinkRequest, reply) =>
    handleProject(request, reply, actor => {
      const linkCode = PublicCodeSchema.safeParse(request.params.linkCode);
      if (!linkCode.success) throw new DomainError('wiki_link_invalid', '关联边编码无效。');
      return wikiGraph.deleteLink({ ...actor, linkCode: linkCode.data });
    }));

  app.get('/memory/personal/wiki-graph', { logLevel: 'silent' }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!hasAuthenticatedSession(request) || !request.principal) return unauthorized(reply);
    try {
      const query = request.query as Record<string, unknown> | undefined;
      if (query && Object.keys(query).length > 0) {
        throw new DomainError('invalid_request', '个人记忆图谱不接受额外查询参数。');
      }
      return { ok: true, data: await wikiGraph.getPersonalGraph({ principalCode: request.principal }) };
    } catch (error) {
      if (error instanceof DomainError) {
        return reply.code(httpStatusForError(error.code)).send({ ok: false, error: error.toJSON() });
      }
      request.log.error('Personal wiki graph request failed');
      return reply.code(500).send({ ok: false, error: { code: 'internal_error', message: '个人记忆图谱请求失败。' } });
    }
  });
}
