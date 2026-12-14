import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AccessDb } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { openModelKey } from './memory-model-secret.js';

export const isMemoryModelId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9._:/+@-]{1,160}$/u.test(value) && !value.includes('://');

// Return the gateway root, including custom routing prefixes. An ID or secret
// must never be obtained from URL userinfo, queries or fragments.
export function memoryModelRoot(value: string, ollama = false) {
  if (!/^https?:\/\//iu.test(value) || value.length > 2048 || /[\s\\?#]/u.test(value) ||
    [...value].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return '';
  let base: URL;
  try { base = new URL(value); } catch { return ''; }
  if (base.username || base.password || (base.protocol !== 'https:' &&
    !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) return '';
  const path = base.pathname.replace(/\/+$/u, '');
  const root = base.origin + (ollama ? path : path.replace(/\/+chat\/completions$/u, ''));
  return root.length <= 2048 ? root : '';
}

const savedModel = z.strictObject({
  baseUrl: z.string().refine(url => memoryModelRoot(url) === url && !!url),
  model: z.string().refine(isMemoryModelId),
  jsonMode: z.boolean(),
  // An environment reference retains key rotation without copying a deployment key to the database.
  credential: z.union([z.null(), z.literal('environment'), z.string().startsWith('v1:').max(8192)]),
});

export type MemoryModelSettings = z.infer<typeof savedModel> & {
  provider: 'openai-compatible' | 'openai' | 'ollama' | 'invalid-configuration';
  source: 'admin' | 'environment';
};

function invalidSettings(source: MemoryModelSettings['source']): MemoryModelSettings {
  return { provider: 'invalid-configuration', source, baseUrl: '', model: '', jsonMode: false, credential: null };
}

export function memoryModelSettings(): MemoryModelSettings {
  // Only legacy installations inherit the original loopback URL and model.
  const provider = process.env.TSP_MEMORY_PROVIDER ?? 'ollama';
  if (provider !== 'openai-compatible' && provider !== 'openai' && provider !== 'ollama') return invalidSettings('environment');
  const legacy = provider !== 'openai-compatible';
  const localUrl = provider === 'openai' ? 'http://127.0.0.1:11434/v1' : 'http://127.0.0.1:11434';
  const baseUrl = process.env.TSP_MEMORY_BASE_URL?.trim() || (legacy ? localUrl : '');
  return {
    provider, source: 'environment', baseUrl: memoryModelRoot(baseUrl, provider === 'ollama'),
    model: process.env.TSP_MEMORY_MODEL?.trim() || (legacy ? 'hub-qwen2.5:latest' : ''),
    jsonMode: process.env.TSP_MEMORY_JSON_MODE !== '0',
    credential: provider !== 'ollama' && (process.env.TSP_MEMORY_API_KEY_FILE || process.env.TSP_MEMORY_API_KEY?.trim()) ? 'environment' : null,
  };
}

export async function currentMemoryModel(db: AccessDb, lock = false): Promise<{ settings: MemoryModelSettings; revision: number }> {
  const table = schema.systemSettings;
  const query = db.select({ saved: table.memory_model_json, revision: table.memory_model_revision }).from(table).where(eq(table.id, 1));
  const [row] = await (lock ? query.for('update') : query);
  const revision = row?.revision ?? 0;
  if (row?.saved == null) return { settings: memoryModelSettings(), revision };
  const parsed = savedModel.safeParse(row.saved);
  // A corrupt override must never redirect work to the original deployment.
  const settings: MemoryModelSettings = parsed.success
    ? { ...parsed.data, provider: 'openai-compatible', source: 'admin' }
    : invalidSettings('admin');
  return { settings, revision };
}

async function configuredKey({ baseUrl, credential }: MemoryModelSettings) {
  if (!credential) return;
  if (credential !== 'environment') return openModelKey(baseUrl, credential);
  const env = memoryModelSettings();
  if (env.baseUrl !== baseUrl || !env.credential) throw Error('Gateway configuration changed');
  const file = process.env.TSP_MEMORY_API_KEY_FILE;
  if (file && !isAbsolute(file)) throw Error('Expected an absolute memory model key path');
  const key = (file ? await readFile(file, 'utf8') : process.env.TSP_MEMORY_API_KEY ?? '').trim();
  if (!key || /[\r\n\0]/u.test(key)) throw Error('Invalid memory model key');
  return key;
}

export async function memoryModelConnection(settings: MemoryModelSettings, resource: 'chat' | 'models', draftKey?: string) {
  const { provider, baseUrl, model } = settings;
  if (!baseUrl || provider === 'invalid-configuration' || (resource === 'chat' && !model)) throw Error('Missing memory model configuration');
  if (provider === 'ollama') {
    if (resource !== 'chat') throw Error('Model listing requires a compatible gateway');
    return { url: baseUrl + '/api/chat', apiKey: undefined };
  }
  const url = baseUrl + (resource === 'chat' ? '/chat/completions' : '/models');
  return { url, apiKey: draftKey ?? await configuredKey(settings) };
}
