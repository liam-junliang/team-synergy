import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { hostEnvironment, instructions, modelInput, run, type Responder } from './responder-process.js';

// OpenCode merges machine-managed settings after OPENCODE_CONFIG_CONTENT.
// Do not start a turn where a later source could enable plugins or tools.
function managed() {
  if (process.platform === 'darwin') {
    const preferences = '/Library/Managed Preferences';
    if (['', userInfo().username].some(name => existsSync(path.join(preferences, name, 'ai.opencode.managed.plist')))) return true;
  }
  const directory = process.platform === 'win32' ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'opencode')
    : process.platform === 'darwin' ? '/Library/Application Support/opencode' : '/etc/opencode';
  return ['opencode.json', 'opencode.jsonc'].some(file => existsSync(path.join(directory, file)));
}

// Only the selected loopback route is copied. Never load the host's plugins,
// permissions, MCP servers or auth.json in a disposable consultation process.
async function localModel(home: string) {
  const file = path.join(home, 'opencode.json');
  if (existsSync(file + 'c')) return;
  if (!existsSync(file)) return null;
  const config = JSON.parse(await readFile(file, 'utf8'));
  if (!config?.model) return null;
  const match = /^([a-z0-9][\w-]*)\/([\w.:/-]+)$/iu.exec(config.model);
  if (!match?.[1] || !match[2] || typeof config.model !== 'string') return;
  const provider = match[1], model = match[2], route = config.provider?.[provider];
  if (route?.npm !== '@ai-sdk/openai-compatible' || !Object.hasOwn(route.models ?? {}, model) ||
      !route.options?.baseURL || Object.keys(route.options).some(key => key !== 'baseURL') || route.env?.length ||
      config.disabled_providers?.includes(provider) || (config.enabled_providers && !config.enabled_providers.includes(provider))) return;
  const url = new URL(route.options.baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) return;
  const permission = { '*': 'deny' };
  const settings = {
    model: config.model, enabled_providers: [provider], share: 'disabled', snapshot: false, permission,
    default_agent: 'tsp', agent: { tsp: { mode: 'primary', prompt: instructions, permission }, summary: { disable: true }, title: { disable: true } },
    provider: { [provider]: { npm: route.npm, name: provider, options: { baseURL: url.href }, models: { [model]: { name: model } } } },
  };
  return { provider, model: config.model, settings: JSON.stringify(settings) };
}

// Resolve the path only when the owner binds this profile, not from the daemon's environment.
export function openCodeHistoryPath(home: string) {
  const configured = process.env.OPENCODE_DB;
  if (configured !== undefined) return path.isAbsolute(configured) ? configured : undefined;
  const defaultHome = path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'opencode');
  if (path.relative(home, defaultHome)) return;
  const data = process.env.XDG_DATA_HOME ?? path.join(homedir(), '.local', 'share');
  const file = path.join(data, 'opencode', 'opencode.db');
  if (path.isAbsolute(file)) return file;
}

function writableHistory(file?: string) {
  if (!file) return;
  try {
    if (!statSync(file).isFile()) return;
    accessSync(file, constants.R_OK | constants.W_OK);
    return file;
  } catch { return; }
}

async function invoke(runtime: string, signal: AbortSignal, args: string[], settings?: string, prompt?: string, db?: string) {
  signal.throwIfAborted();
  if (managed()) throw new Error('opencode_managed');
  const home = await mkdtemp(path.join(tmpdir(), 'tsp-opencode-'));
  try {
    const env = {
      ...hostEnvironment(), HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
      HTTPS_PROXY: undefined, HTTP_PROXY: undefined, NO_PROXY: 'localhost,127.0.0.1,::1',
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'),
      OPENCODE_DB: db ?? ':memory:', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1', OPENCODE_PURE: '1', OPENCODE_PERMISSION: '{"*":"deny"}',
      OPENCODE_CONFIG_CONTENT: settings,
    };
    return await run(runtime, env, args, signal, prompt, 'opencode');
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

function finalText(output: string) {
  const events = output.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  const first = events.shift(), last = events.pop();
  if (first?.type !== 'step_start' || last?.type !== 'step_finish' || last.part?.reason !== 'stop' ||
      !first.sessionID || last.sessionID !== first.sessionID ||
      events.some(event => event.sessionID !== first.sessionID || event.type !== 'text' || typeof event.part?.text !== 'string')) {
    throw new Error('opencode_incomplete');
  }
  return { text: events.map(event => event.part.text).join('\n'), id: first.sessionID };
}

export async function openOpenCode(runtime: string, signal: AbortSignal, check: AbortSignal, hostHome?: string, historyFile?: string) {
  if (managed()) return { status: 'unsupported' as const, detail: '当前设备的 OpenCode 受管理配置可能覆盖只读限制。' };
  if ((await invoke(runtime, check, ['--version'])).trim() !== '1.14.21') {
    return { status: 'unsupported' as const, detail: '目前仅验证了 OpenCode 1.14.21 的工具隔离。' };
  }
  const home = hostHome ?? path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'opencode');
  const route = await localModel(home);
  if (route === undefined) {
    return { status: 'unsupported' as const, detail: 'OpenCode 暂支持 opencode.json 明确指定的本机免密 OpenAI 兼容模型。' };
  }
  if (!route || !(await invoke(runtime, check, ['models', route.provider], route.settings)).split(/\r?\n/u).includes(route.model)) {
    return { status: 'model_required' as const, detail: '请在 OpenCode 中明确配置可用的默认模型。' };
  }
  const args = ['run', '--format', 'json', '--model', route.model, '--agent', 'tsp', '--title', 'Team Synergy'];
  const respond: Responder = async (content, mode, saved) => {
    const turn = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const db = mode === 'client' ? writableHistory(historyFile) : undefined;
    const result = finalText(await invoke(runtime, turn, args, route.settings, modelInput(content), db));
    if (mode === 'client') saved?.(!!db, db ? result.id : undefined);
    return result.text;
  };
  return { status: 'ready' as const, respond };
}
