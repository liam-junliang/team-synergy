import { DomainError } from '@team-synergy/domain';
import type { Db } from '@team-synergy/persistence';
import { currentMemoryModel, isMemoryModelId, memoryModelConnection, type MemoryModelSettings } from './memory-model-config.js';
import { beginMemoryModelRequest } from './memory-observability.js';

type Message = { role: 'system' | 'user'; content: string };
type Options = { fetchImpl?: typeof fetch; draftKey?: string; probe?: boolean; ollamaFormat?: object };

export const modelUnavailable = () => new DomainError('memory_model_unavailable', '记忆整理服务暂不可用，请检查模型配置或稍后重试。');

// The upstream can be a private proxy. Never pass error bodies, arbitrary
// response fields or unbounded output through to the rest of the application.
async function modelEnvelope(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw modelUnavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > 1024 * 1024) {
      await reader.cancel();
      throw modelUnavailable();
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function listMemoryModels(settings: MemoryModelSettings, draftKey?: string) {
  try {
    const { url, apiKey } = await memoryModelConnection(settings, 'models', draftKey);
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: apiKey ? { authorization: 'Bearer ' + apiKey } : {},
    });
    const { data } = await modelEnvelope(response) as { data?: { id?: unknown }[] };
    if (!Array.isArray(data)) throw modelUnavailable();
    const ids = data.map(item => item?.id).filter(isMemoryModelId).filter(id => !apiKey || !id.includes(apiKey));
    if (!ids.length) throw modelUnavailable();
    return [...new Set(ids)];
  } catch {
    throw new DomainError('memory_model_unavailable', '无法读取模型列表，请检查网关和密钥。若网关不提供列表，可直接填写模型 ID。');
  }
}

export async function postMemoryJson(settings: MemoryModelSettings, messages: Message[], options: Options = {}): Promise<unknown> {
  let observed: ((success: boolean) => void) | undefined;
  try {
    const { url, apiKey } = await memoryModelConnection(settings, 'chat', options.draftKey);
    const { model } = settings;
    const chatCompletions = settings.provider !== 'ollama';
    const request = options.fetchImpl ?? fetch;
    // Synthetic administrator tests and injected probes do not represent real work.
    if (!options.probe && request === fetch) observed = beginMemoryModelRequest();
    const response = await request(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
      headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify(chatCompletions ? {
        model, stream: false, messages, temperature: 0, max_tokens: 512,
        ...(settings.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      } : {
        model, stream: false, messages,
        options: { temperature: 0, seed: 73, num_ctx: 4096, num_predict: options.ollamaFormat ? 256 : 512 },
        format: options.ollamaFormat ?? 'json',
      }),
    });
    const envelope = await modelEnvelope(response) as {message?:{content?:unknown};choices?:{message?:{content?:unknown}}[]};
    const content = chatCompletions ? envelope.choices?.[0]?.message?.content : envelope.message?.content;
    if (typeof content !== 'string') throw modelUnavailable();
    const raw = JSON.parse(content);
    observed?.(true);
    return raw;
  } catch {
    observed?.(false);
    throw modelUnavailable();
  }
}

/** Sleep summarization also requires the agent owner's opt-in at the call site. */
export async function requestMemoryJson(db: Db, messages: Message[]): Promise<unknown> {
  if (process.env.TSP_MEMORY_ENABLED !== '1') throw modelUnavailable();
  const { settings } = await currentMemoryModel(db);
  if (settings.source === 'environment' && (!process.env.TSP_MEMORY_PROVIDER || !process.env.TSP_MEMORY_MODEL?.trim())) {
    throw modelUnavailable();
  }
  return postMemoryJson(settings, messages);
}
