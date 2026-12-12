import { readFile } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { createPluginUseCases } from '@team-synergy/application';
import { maxPluginArtifactBytes, pluginActions, pluginHosts, pluginKinds, pluginScopes } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { unauthorized } from '../auth.js';
import { bundledArtifacts, readCollabPlugin, readVerifiedArtifacts } from '../bundled-plugins.js';
import { inspectPluginArchive } from '../plugin-archive-inspection.js';

const code = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{20}$/u);
const revision = z.number().int().positive().max(999_999_999);
const revisionParam = z.string().regex(/^[1-9]\d{0,8}$/u).transform(Number);
const host = z.enum(pluginHosts);
const filename = z.string().regex(/^[a-z\d][a-z\d._-]{0,143}$/iu);
const releaseInput = z.strictObject({
  name: z.string().trim().min(1).max(140),
  version: z.string().trim().min(1).max(100),
  description: z.string().max(4000).optional(),
  source_url: z.string().max(2048).optional(),
  source_commit: z.string().max(128).optional(),
  license: z.string().max(140).optional(),
  change_summary: z.string().max(3000).optional(),
  targets: z.array(z.strictObject({
    host, source_url: z.string().max(2048).optional(),
    installation_instructions: z.string().max(4000).optional(),
    host_version: z.string().max(100).optional(), verified: z.boolean().optional(),
  })).max(pluginHosts.length),
});
const createInput = z.strictObject({
  scope_type: z.enum(pluginScopes), project_code: code.optional(),
  kind: z.enum(pluginKinds), release: releaseInput.optional(),
  source: z.strictObject({ plugin_code: code, revision }).optional(),
});
const listInput = z.strictObject({
  scope: z.enum(pluginScopes).default('platform'), project_code: code.optional(), host: host.optional(),
  q: z.string().max(200).optional(), management: z.literal('1').optional(),
  cursor: code.optional(), limit: z.string().regex(/^[1-9]\d{0,2}$/u).transform(Number).pipe(z.number().max(200)).optional(),
});
const codeParam = z.object({ code });
const versionParams = codeParam.extend({ revision: revisionParam });
const targetParams = versionParams.extend({ host });
const actionInput = z.strictObject({ action: z.enum(pluginActions), reason: z.string().max(2000).optional() });
const saveInput = z.strictObject({ revision });
const detailInput = z.object({ view: z.literal('personal').optional() });
const diagramDesignManifest = z.object({
  schema_version: z.literal(1), plugin: z.literal('diagram-design'), version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  upstream: z.object({
    repository: z.literal('https://github.com/cathrynlavery/diagram-design'), commit: z.string().regex(/^[a-f\d]{40}$/u),
  }),
  artifacts: bundledArtifacts,
});
const nativeSmoke = {
  version: '2.6.192', commit: '8a6398c954b61fd98e0a7cfbd4f384ec10e1b7d6',
  hosts: {
    codex: { version: '0.145.0', sha256: '1a531848e8cb8132adddc7832da8e65f13aa073bf6113d679d0afc42316fad11' },
    dsh: { version: '0.2.2-rc.5', sha256: 'd675b43c3f7f6d6381d46797c5f98b7fc63cd81ad25f03515a3ca769484d6ecb' },
    claudecode: { version: '2.1.76', sha256: '087b638eaa3687150319ee47b306bcad98d4d5822f9f7ca1d337e50270eb9011' },
  },
} as const;

function parse<T extends z.ZodType>(type: T, input: unknown): z.output<T> {
  const result = type.safeParse(input);
  if (!result.success) throw new DomainError('plugin_invalid', '插件参数无效');
  return result.data;
}

function hasPluginSession(request: FastifyRequest) {
  return Boolean(request.principal && (request.authKind === 'cookie' || request.authKind === 'bearer'));
}

function route(
  run: (principalCode: string, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!hasPluginSession(request) || !request.principal) return unauthorized(reply);
    try {
      const data = await run(request.principal, request, reply);
      if (!reply.sent) return { ok: true, data: data ?? null };
    } catch (error) {
      if (error instanceof DomainError) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  };
}

async function readDiagramDesign() {
  try {
    const directory = new URL('../../dist/diagram-design-plugins/', import.meta.url);
    const bytes = await readFile(new URL('manifest.json', directory), 'utf8');
    const manifest = diagramDesignManifest.parse(JSON.parse(bytes));
    const artifacts = await readVerifiedArtifacts(directory, `diagram-design-${manifest.version}`, manifest.artifacts);
    return {
      release: {
        name: 'Diagram Design', version: manifest.version, license: 'MIT',
        description: '生成架构图、流程图、时序图与数据图，输出包含 SVG 的独立 HTML 文件。',
        source_url: manifest.upstream.repository, source_commit: manifest.upstream.commit,
        targets: manifest.artifacts.map(artifact => {
          const tested = nativeSmoke.hosts[artifact.host];
          const verified = manifest.version === nativeSmoke.version && manifest.upstream.commit === nativeSmoke.commit &&
            artifact.sha256 === tested.sha256;
          return {
            host: artifact.host, installation_instructions: artifact.installation_instructions,
            host_version: verified ? tested.version : undefined, verified,
          };
        }),
      },
      artifacts,
    };
  } catch {
    throw new DomainError('plugin_bundle_unavailable', '当前部署的 Diagram Design 发行包缺失或校验失败');
  }
}

export function registerPluginRoutes(app: FastifyInstance, db: Db): void {
  const plugins = createPluginUseCases(db);
  const activeUploads = new WeakSet<FastifyRequest>();
  let uploadCount = 0;
  function finishUpload(request: FastifyRequest) {
    if (activeUploads.delete(request)) uploadCount--;
  }
  app.register(async scope => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: maxPluginArtifactBytes },
      (_request, body, done) => done(null, body));
    scope.get('/plugins', route(async (principalCode, request) => {
      const input = parse(listInput, request.query);
      return plugins.list({ principalCode, scope: input.scope, projectCode: input.project_code,
        host: input.host, q: input.q, cursor: input.cursor, limit: input.limit, includeDrafts: input.management === '1' });
    }));
    scope.get('/plugins/:code', route(async (principalCode, request) => {
      const view = parse(detailInput, request.query).view;
      return plugins.get({ principalCode, ...parse(codeParam, request.params), preferSaved: view === 'personal' });
    }));
    scope.post('/plugins', route(async (principalCode, request) => {
      return plugins.create({ principalCode, input: parse(createInput, request.body) });
    }));
    scope.post('/plugins/:code/versions', route(async (principalCode, request) => {
      return plugins.revise({ principalCode, ...parse(codeParam, request.params), input: parse(releaseInput, request.body) });
    }));
    scope.put('/plugins/:code/versions/:revision/targets/:host/upload', {
      bodyLimit: maxPluginArtifactBytes,
      onRequest: async (request, reply) => {
        if (!hasPluginSession(request)) return unauthorized(reply);
        if (uploadCount >= 4) return reply.code(429).send({
          ok: false, error: { code: 'slow_down', message: '插件上传繁忙，请稍后重试' },
        });
        activeUploads.add(request);
        uploadCount++;
      },
      onResponse: async request => finishUpload(request),
      onRequestAbort: async request => finishUpload(request),
      onTimeout: async request => finishUpload(request),
    }, route(async (principalCode, request) => {
      const target = parse(targetParams, request.params);
      const name = parse(filename, request.headers['x-plugin-filename']);
      if (!Buffer.isBuffer(request.body)) throw new DomainError('plugin_invalid', '请上传插件压缩包');
      inspectPluginArchive(target.host, name, request.body);
      return plugins.upload({ principalCode, ...target, filename: name, bytes: request.body });
    }));
    scope.get('/plugins/:code/versions/:revision/targets/:host/download', route(async (principalCode, request, reply) => {
      const file = await plugins.download({ principalCode, ...parse(targetParams, request.params) });
      const name = encodeURIComponent(file.filename).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
      reply.type('application/octet-stream')
        .header('Content-Disposition', `attachment; filename="plugin-download"; filename*=UTF-8''${name}`)
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Artifact-SHA256', file.sha256)
        .send(file.bytes);
    }));
    scope.post('/plugins/:code/versions/:revision/actions', route(async (principalCode, request) => {
      return plugins.transition({ principalCode, ...parse(versionParams, request.params), ...parse(actionInput, request.body) });
    }));
    scope.post('/plugins/:code/archive', route(async (principalCode, request) => {
      return plugins.archive({ principalCode, ...parse(codeParam, request.params) });
    }));
    scope.put('/plugins/:code/save', route(async (principalCode, request) => {
      return plugins.save({ principalCode, ...parse(codeParam, request.params), ...parse(saveInput, request.body) });
    }));
    scope.delete('/plugins/:code/save', route(async (principalCode, request) => {
      return plugins.unsave({ principalCode, ...parse(codeParam, request.params) });
    }));
    const collabPath = '/plugins/platform/team-synergy-collab';
    scope.get(collabPath, route(async () => {
      const { manifest } = await readCollabPlugin();
      return { manifest, downloads: Object.fromEntries(manifest.artifacts.map(artifact =>
        [artifact.host, `${collabPath}/targets/${artifact.host}/download`])) };
    }));
    scope.get(collabPath + '/targets/:host/download', route(async (_principalCode, request, reply) => {
      const target = parse(z.object({ host }), request.params);
      const { artifacts } = await readCollabPlugin();
      const file = artifacts.find(artifact => artifact.host === target.host);
      if (!file) throw new DomainError('plugin_bundle_unavailable', '当前部署的协作插件安装包缺失或校验失败');
      reply.type('application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${file.filename}"`)
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Artifact-SHA256', file.sha256)
        .send(file.bytes);
    }));
    scope.post('/plugins/platform/diagram-design/import', route(async (principalCode) => {
      const [admin] = await db.select({ id: schema.users.id }).from(schema.users).where(and(
        eq(schema.users.code, principalCode), eq(schema.users.is_system_admin, true), eq(schema.users.status, 'active'),
        eq(schema.users.pending_deletion, false), isNull(schema.users.deleted_at),
      )).limit(1);
      if (!admin) throw new DomainError('plugin_forbidden', '只有平台管理员可以导入内置插件');
      return plugins.importDiagramDesign({ principalCode, ...await readDiagramDesign() });
    }));
  });
}
