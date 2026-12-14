import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { createPublicCode, insertAudit, now, type AccessDb } from '@team-synergy/application';
import { DomainError, toAuditEvent } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { httpStatusForError } from '../error-status.js';
import {
  currentMemoryModel, isMemoryModelId, memoryModelRoot, memoryModelSettings, type MemoryModelSettings,
} from '../memory-model-config.js';
import { listMemoryModels, modelUnavailable, postMemoryJson } from '../memory-model-request.js';
import { sealModelKey } from '../memory-model-secret.js';

const base = '/admin/settings/memory-model';
const revision = z.number().int().nonnegative();
const resetInput = z.strictObject({ base_revision: revision, reset: z.literal(true) });
const draftInput = z.strictObject({
  base_revision: revision,
  base_url: z.string().max(2048).transform(value => memoryModelRoot(value.trim())).refine(Boolean),
  model: z.string().trim().max(160).optional(),
  json_mode: z.boolean().optional(),
  api_key: z.string().regex(/^[!-~]{1,4096}$/u).nullable().optional(),
});
type Draft = z.infer<typeof draftInput>;
type Snapshot = Awaited<ReturnType<typeof currentMemoryModel>>;

async function admin(db: AccessDb, request: FastifyRequest, lock = false) {
  if (!request.principal || !['bearer', 'cookie'].includes(request.authKind ?? '') || request.passwordChangeRequired) {
    throw new DomainError('unauthorized', '需要有效的账号会话。');
  }
  const users = schema.users;
  const query = db.select({ id: users.id }).from(users).where(and(
    eq(users.code, request.principal), eq(users.is_system_admin, true), eq(users.status, 'active'),
    eq(users.pending_deletion, false), isNull(users.deleted_at), eq(users.must_change_password, false),
  )).limit(1);
  const [user] = await (lock ? query.for('share') : query);
  if (!user) throw new DomainError('settings_forbidden', '只有系统管理员可以配置记忆模型。');
  return user;
}

function view({ settings, revision }: Snapshot) {
  return {
    provider: settings.provider, base_url: settings.baseUrl, model: isMemoryModelId(settings.model) ? settings.model : '',
    json_mode: settings.jsonMode, has_key: !!settings.credential, source: settings.source, revision,
    enabled: process.env.TSP_MEMORY_ENABLED === '1',
  };
}

function checkRevision(snapshot: Snapshot, expected: number) {
  if (snapshot.revision !== expected) throw new DomainError('settings_revision_conflict', '记忆模型配置已更新，请刷新后重试。');
}

function candidate(input: Draft, current: Snapshot, listing = false): MemoryModelSettings {
  checkRevision(current, input.base_revision);
  if (!listing && (!isMemoryModelId(input.model) || input.api_key === input.model)) {
    throw new DomainError('settings_input_invalid', '请填写有效的模型 ID。');
  }
  // A saved key is bound to the whole gateway root, including tenancy paths.
  const retain = input.api_key === undefined && input.base_url === current.settings.baseUrl;
  return {
    provider: 'openai-compatible', source: 'admin', model: input.model ?? '', baseUrl: input.base_url,
    jsonMode: input.json_mode ?? current.settings.jsonMode,
    credential: retain ? current.settings.credential : null,
  };
}

async function save(db: Db, request: FastifyRequest) {
  return db.transaction(async tx => {
    const actor = await admin(tx, request, true);
    const input = z.union([resetInput, draftInput]).parse(request.body);
    const table = schema.systemSettings;
    await tx.insert(table).values({ id: 1 }).onConflictDoNothing();
    const current = await currentMemoryModel(tx, true);
    checkRevision(current, input.base_revision);
    const reset = 'reset' in input;
    const settings = reset ? memoryModelSettings() : candidate(input, current);
    if (!reset && input.api_key) {
      try { settings.credential = await sealModelKey(settings.baseUrl, input.api_key); }
      catch { throw new DomainError('memory_model_unavailable', '无法保护模型密钥，请检查服务端私有密钥文件和目录权限。'); }
    }
    const old = current.settings;
    if (old.source === settings.source && old.model === settings.model && old.baseUrl === settings.baseUrl &&
      old.jsonMode === settings.jsonMode && old.credential === settings.credential) return view(current);

    const { baseUrl, model, jsonMode, credential } = settings;
    const next = current.revision + 1;
    await tx.update(table).set({
      memory_model_json: reset ? null : { baseUrl, model, jsonMode, credential },
      memory_model_revision: next,
    }).where(eq(table.id, 1));
    await insertAudit(tx, toAuditEvent({
      entity_type: 'system_settings', entity_id: 1n, principal_id: actor.id,
      base_snapshot: current.revision, action: 'system_settings.memory_model_updated',
      payload: { revision: next, source: settings.source, gateway_changed: old.baseUrl !== baseUrl,
        model_changed: old.model !== model, credential_changed: old.credential !== credential },
    }, createPublicCode(), now()));
    return view({ settings, revision: next });
  });
}

export function registerAdminMemoryModelRoutes(app: FastifyInstance, db: Db) {
  app.register(async scope => {
    const options = { logLevel: 'silent', bodyLimit: 8192 } as const;
    scope.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); });
    // Also sanitize parser errors: a malformed JSON body may contain a key.
    scope.setErrorHandler((error, _request, reply) => {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 413) return reply.code(413).send({ ok: false, error: { code: 'request_body_too_large', message: '配置内容过长。' } });
      const invalid = error instanceof z.ZodError || status === 400 || status === 415;
      const safe = error instanceof DomainError ? error : invalid
        ? new DomainError('settings_input_invalid', '请检查网关地址、模型 ID 和密钥格式。远端网关需要 HTTPS。')
        : new DomainError('internal_error', '暂时无法处理记忆模型配置。');
      return reply.code(httpStatusForError(safe.code)).send({ ok: false, error: { code: safe.code, message: safe.message } });
    });
    scope.get(base, options, async request => {
      await admin(db, request);
      return { ok: true, data: view(await currentMemoryModel(db)) };
    });
    scope.put(base, options, async request => ({ ok: true, data: await save(db, request) }));
    for (const action of ['models', 'test']) {
      scope.post(base + '/' + action, options, async request => {
        await admin(db, request);
        const input = draftInput.parse(request.body);
        const settings = candidate(input, await currentMemoryModel(db), action === 'models');
        const draftKey = input.api_key ?? undefined;
        if (action === 'models') return { ok: true, data: { models: await listMemoryModels(settings, draftKey) } };
        const result = await postMemoryJson(settings, [
          { role: 'system', content: '仅返回 JSON 对象 {"ok":true}。' },
          { role: 'user', content: '连接测试' },
        ], { draftKey, probe: true });
        if (!result || (result as { ok?: unknown }).ok !== true) throw modelUnavailable();
        return { ok: true, data: { ok: true } };
      });
    }
  });
}
