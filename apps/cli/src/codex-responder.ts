import { A2A_MAX_JSON_BYTES } from '@team-synergy/contracts';
import { harnessRuntimePath } from './memory-harness-install.js';
import { hostEnvironment, instructions, modelInput, run, type Responder } from './responder-process.js';

const disabled = ['apps', 'hooks', 'plugins', 'remote_plugin', 'shell_tool', 'shell_snapshot', 'view_image',
  'image_generation', 'computer_use', 'browser_use', 'multi_agent', 'multi_agent_v2', 'memories',
  'request_permissions_tool', 'skill_mcp_dependency_install', 'code_mode_host', 'tool_suggest', 'goals', 'in_app_browser'];
const settings = ['approval_policy="never"', 'web_search="disabled"', 'mcp_servers={}', 'project_doc_max_bytes=0',
  'skills.include_instructions=false', 'skills.bundled.enabled=false', 'developer_instructions=' + JSON.stringify(instructions)];
const disableFlags = disabled.flatMap(flag => ['--disable', flag]);
const execArgs = ['exec', '--json', '--strict-config', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
  '--skip-git-repo-check', ...disableFlags, ...settings.flatMap(key => ['-c', key]), '-'];

function finalAnswer(output: string) {
  let threadId;
  let answer = '';
  let completed = false;
  for (const line of output.trim().split(/\r?\n/u)) {
    const event = JSON.parse(line);
    if (event.type === 'thread.started') threadId = event.thread_id;
    if (event.type === 'turn.failed' || event.type === 'error') throw new Error('codex_turn_failed');
    if (event.type === 'turn.completed') completed = true;
    if (!event.type?.startsWith('item.')) continue;
    if (!['agent_message', 'reasoning', 'error'].includes(event.item?.type)) throw new Error('codex_unexpected_tool');
    if (event.type === 'item.completed' && event.item.type === 'agent_message' &&
        (!event.item.phase || event.item.phase === 'final_answer')) answer = event.item.text.trim();
  }
  if (!completed || !answer || answer.includes('\0') || Buffer.byteLength(answer) > A2A_MAX_JSON_BYTES) {
    throw new Error('codex_incomplete');
  }
  return { answer, threadId };
}

export async function prepareCodexResponder(signal: AbortSignal, executable?: string, hostHome?: string): Promise<Responder | undefined> {
  const runtime = harnessRuntimePath('codex', executable);
  const env = hostEnvironment();
  env.TSP_CODEX_WAKE_CHILD = '1';
  if (hostHome || process.env.CODEX_HOME) env.CODEX_HOME = hostHome || process.env.CODEX_HOME;
  const check = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const help = await run(runtime, env, ['exec', '--help'], check);
  if (!['--ignore-user-config', '--ephemeral', '--strict-config', '--json', '--sandbox'].every(flag => help.includes(flag))) {
    return undefined;
  }
  // Reject incompatible feature flags before taking any request out of the shared inbox.
  await run(runtime, env, ['login', 'status', ...disableFlags], check);
  return async (content, mode, saved) => {
    const turn = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    // Always start a new exec. Opting into history changes persistence, never the sandbox or the active thread.
    const args = mode === 'client' ? execArgs.filter(arg => arg !== '--ephemeral') : execArgs;
    const output = await run(runtime, env, args, turn, modelInput(content));
    const { answer, threadId } = finalAnswer(output);
    if (mode === 'client' && threadId) saved?.(true, threadId);
    return answer;
  };
}
