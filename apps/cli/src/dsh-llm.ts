/**
 * One-shot subprocess. Resolve the official DSH application's own model services
 * beside its launcher. Never start a profile, agent loop, command or tool registry.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { A2A_MAX_JSON_BYTES } from '@team-synergy/contracts';
import { instructions } from './responder-process.js';

type Config = Record<string, unknown>;
type Chunk = { type: string; text?: string; blockType?: string; reason?: { kind?: string } };
type Context = {
  plugin(plugin: unknown, config?: Config): Promise<void>;
  fiber: { dispose(): Promise<void> };
  credentials: { describe(ref: string): Promise<{ configured: boolean }> };
  llm: {
    listModels(provider: string): Promise<{ id: string }[]>;
    stream(options: Config): AsyncIterable<Chunk>;
  };
};
const object = (value: unknown): value is Config => !!value && typeof value === 'object' && !Array.isArray(value);

// Read only declarative model settings. Other profile entries, including plugin
// inserts, commands and YAML executable tags, must never run in this process.
function modelSettings(home: string, load: (input: string) => unknown) {
  function layer(directory: string) {
    const file = path.join(directory, 'cordis.patch.yml');
    if (!existsSync(file)) return [];
    const rows = load(readFileSync(file, 'utf8'));
    if (!Array.isArray(rows)) throw new Error('unsupported');
    return rows.filter(object).filter(row => typeof row.id === 'string' &&
      ['agent-default-model', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai'].includes(row.id));
  }
  const web = layer(path.join(home, 'profiles', 'web'));
  // Adopt one profile as a whole, then apply DSH's home-level replacements.
  const desktop = web.some(row => row.id === 'agent-default-model') ? [] : layer(path.join(home, 'profiles', 'desktop'));
  const selected = desktop.some(row => row.id === 'agent-default-model') ? desktop : web;
  const rows = [...selected, ...layer(home)];
  return (id: string) => {
    let config: Config | undefined, disabled = false;
    for (const row of rows) {
      if (row.id !== id) continue;
      if (typeof row.disabled === 'boolean') disabled = row.disabled;
      if (row.config !== undefined) {
        if (!object(row.config)) throw new Error('unsupported');
        config = row.config;
      }
    }
    if (disabled) throw new Error('unsupported');
    return config;
  };
}

async function reply(ctx: Context, route: Config, input: string) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: input }] }];
  let answer = '', completed = false, size = 0;
  for await (const chunk of ctx.llm.stream({ ...route, messages, system: instructions, tools: [] })) {
    if (completed || chunk.blockType === 'tool-call' || chunk.type === 'tool-call-delta') throw new Error('unexpected_tool');
    if (chunk.type === 'text-delta' && chunk.text) {
      size += Buffer.byteLength(chunk.text);
      if (size > A2A_MAX_JSON_BYTES) throw new Error('output_limit');
      answer += chunk.text;
    }
    if (chunk.type === 'finish') {
      if (chunk.reason?.kind !== 'stop') throw new Error('incomplete');
      completed = true;
    }
  }
  if (!completed) throw new Error('incomplete');
  return { status: 'ready', answer };
}

async function main() {
  const runtime = process.argv[2], home = process.env.DSH_HOME;
  if (!runtime || !home || !path.isAbsolute(home) || !runtime.endsWith(path.join('lib', 'bin.js'))) {
    return { status: 'unsupported' };
  }
  const require = createRequire(runtime);
  const manifest = require('../package.json');
  if (manifest.name !== '@deepseek-ai/dsh' || manifest.bin?.dsh !== 'lib/bin.js') return { status: 'unsupported' };
  const settings = modelSettings(home, require('js-yaml').load);
  const { provider, model, reasoningEffort } = settings('agent-default-model') ?? {};
  if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim()) {
    return { status: 'model_required' };
  }
  const native = (name: string) => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)).href);
  const { Context } = await native('cordis');
  const ctx: Context = new Context();
  async function mount(name: string, config?: Config) {
    const plugin = await native('dsh-' + name);
    await ctx.plugin(plugin.default ?? plugin, config);
  }
  try {
    await mount('credentials-local', { dshHome: home, watch: false });
    await mount('llm');
    if (provider === 'deepseek-official') {
      await mount('llm-deepseek-api-key', settings('llm-deepseek'));
    } else if (provider === 'deepseek-account') {
      await mount('authorization');
      await mount('deepseek-account');
      await mount('llm-deepseek-account', settings('llm-deepseek-account'));
    } else {
      const routes = settings('llm-pi-ai')?.providers;
      const config = object(routes) ? routes[provider] : undefined;
      if (!object(config) || typeof config.apiKeyEnv !== 'string' ||
          !(await ctx.credentials.describe(config.apiKeyEnv)).configured) return { status: 'model_required' };
      await mount('llm-pi-ai', { providers: { [provider]: config } });
    }
    if (!(await ctx.llm.listModels(provider)).some(item => item.id === model)) return { status: 'model_required' };
    const input = readFileSync(0, 'utf8');
    if (!input) return { status: 'ready' };
    return await reply(ctx, { provider, model, reasoningEffort }, input);
  } finally {
    await ctx.fiber.dispose();
  }
}

// Never forward provider diagnostics or user-specific configuration to the parent.
main().then(result => process.stdout.write(JSON.stringify(result)),
  () => process.stdout.write(JSON.stringify({ status: 'unsupported' })));
