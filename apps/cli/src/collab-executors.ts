import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { A2A_MAX_JSON_BYTES } from '@team-synergy/contracts';
import { prepareCodexResponder } from './codex-responder.js';
import { harnessRuntimePath } from './memory-harness-install.js';
import { openOpenCode } from './opencode-responder.js';
import { hostEnvironment, instructions, modelInput, run, type ConsultationInput, type Responder } from './responder-process.js';

export type ExecutorKind = 'codex' | 'dsh' | 'opencode' | 'claudecode' | 'antigravity';
type Probe = { status: 'ready' | 'unsupported' | 'unavailable' | 'model_required'; protocol: string; detail?: string };
const protocols = { codex: 'codex-exec', dsh: 'dsh-llm', opencode: 'opencode-run', claudecode: 'claude-print',
  antigravity: 'antigravity-mcp' };
const claudeFlags = ['--print', '--safe-mode', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--tools', '', '--disallowedTools', 'mcp__*', '--permission-mode', 'dontAsk', '--no-session-persistence',
  '--max-turns', '1', '--output-format', 'json', '--system-prompt', instructions];

function validAnswer(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > A2A_MAX_JSON_BYTES) {
    throw new Error('executor_incomplete');
  }
  return value.trim();
}

export async function openExecutor(kind: ExecutorKind, signal: AbortSignal, runtime?: string, hostHome?: string, openCodeDb?: string):
    Promise<Probe & { respond?: Responder }> {
  signal.throwIfAborted();
  const protocol = protocols[kind];
  const rejected = (status: Exclude<Probe['status'], 'ready'>, detail: string) => ({ status, protocol, detail });
  const ready = (respond: Responder) => ({ status: 'ready' as const, protocol, respond });
  if (kind === 'antigravity') {
    return rejected('unsupported', 'Antigravity 可通过本地 MCP 协作。当前 agy 尚未验证无工具、无插件的临时只读执行。');
  }
  // Each OpenCode check boots an empty home to verify the CLI and model separately.
  const check = AbortSignal.any([signal, AbortSignal.timeout(kind === 'opencode' ? 35_000 : 15_000)]);
  const turn = () => AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  try {
    const executable = harnessRuntimePath(kind, runtime);
    if (hostHome !== undefined && !path.isAbsolute(hostHome)) return rejected('unavailable', '宿主目录需要绝对路径。');
    if (kind === 'codex') {
      const respond = await prepareCodexResponder(signal, executable, hostHome);
      return respond ? ready(respond) : rejected('unsupported', '当前 Codex 缺少临时只读执行能力。');
    }
    const env = hostEnvironment();
    if (kind === 'dsh') {
      env.DSH_HOME = hostHome ?? process.env.DSH_HOME ?? path.join(homedir(), '.dsh');
      const child = fileURLToPath(new URL('./dsh-llm.js', import.meta.url));
      const invoke = async (content?: ConsultationInput, save = false) => JSON.parse(await run(child, env,
        save ? [executable, '--client-session'] : [executable],
        content === undefined ? check : turn(), content === undefined ? '' : modelInput(content), kind));
      const result = await invoke();
      if (result.status === 'model_required') return rejected('model_required', '请在 DSH 中选择默认模型并完成授权。');
      if (result.status !== 'ready') return rejected('unsupported', '需要支持独立模型服务的 DSH npm 安装和可解析的模型配置。');
      return ready(async (content, mode, saved) => {
        const reply = await invoke(content, mode === 'client');
        const answer = validAnswer(reply.answer);
        if (mode === 'client') saved?.(reply.sessionSaved === true, reply.sessionId);
        return answer;
      });
    }
    if (kind === 'claudecode') {
      if (hostHome || process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = hostHome || process.env.CLAUDE_CONFIG_DIR;
      const help = await run(executable, env, ['--help'], check, '', kind);
      if (!claudeFlags.filter(flag => flag.startsWith('--') && flag !== '--max-turns').every(flag => help.includes(flag))) {
        return rejected('unsupported', '需要支持安全模式、禁用工具和关闭会话持久化的 Claude Code。');
      }
      // Some native builds accept --max-turns but omit it in help. Verify it on a non-inference command.
      const checkArgs = help.includes('--max-turns') ? ['auth', 'status'] : ['--safe-mode', '--max-turns', '1', 'auth', 'status'];
      const auth = await run(executable, env, checkArgs, check, '', kind).catch(() => {
        check.throwIfAborted();
        return '{}';
      });
      if (JSON.parse(auth).loggedIn !== true) return rejected('model_required', '请先登录 Claude Code。');
      return ready(async (content, mode, saved) => {
        const args = mode === 'client' ? claudeFlags.filter(arg => arg !== '--no-session-persistence') : claudeFlags;
        const result = JSON.parse(await run(executable, env, args, turn(), modelInput(content), kind));
        if (result.type !== 'result' || result.subtype !== 'success' || result.is_error !== false) {
          throw new Error('claude_incomplete');
        }
        const answer = validAnswer(result.result);
        if (mode === 'client' && result.session_id) saved?.(true, result.session_id);
        return answer;
      });
    }
    const result = await openOpenCode(executable, signal, check, hostHome, openCodeDb);
    return result.status === 'ready' ? ready(async (content, mode, saved) =>
      validAnswer(await result.respond(content, mode, saved))) : { protocol, ...result };
  } catch {
    signal.throwIfAborted();
    return rejected('unavailable', check.aborted ? '执行器检查超时，请稍后重试。' : '无法启动执行器，请检查安装路径、登录状态和版本。');
  }
}

export async function prepareExecutor(kind: ExecutorKind, signal: AbortSignal, runtime?: string, hostHome?: string):
    Promise<Responder | undefined> {
  return (await openExecutor(kind, signal, runtime, hostHome)).respond;
}

export async function probeExecutor(kind: ExecutorKind, runtime?: string, hostHome?: string): Promise<Probe> {
  const { status, protocol, detail } = await openExecutor(kind, new AbortController().signal, runtime, hostHome);
  return { status, protocol, ...(detail && { detail }) };
}
