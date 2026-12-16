import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { z } from 'zod';
import { hostEnvironment, instructions, modelInput, validAnswer, type ConsultationInput, type Responder } from './responder-process.js';

const agent = 'tsp-readonly';
const definition = [
  '---', 'name: ' + agent, 'description: Team Synergy read-only consultation',
  'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true', 'tools: []',
  'commandExecutionPolicy: off', '---', '', instructions,
  'Respond with exactly one JSON object {"reply":"your answer"}, without Markdown fences or other text.',
].join('\n');
const requiredFlags = ['--stdio', '--agent', '--sandbox', '--include-default-customizations', '--gemini-dir', '--app-data-dir'];
const response = z.strictObject({ reply: z.string() });
const session = z.object({ sessionId: z.uuid(), models: z.object({ currentModelId: z.string().nullish() }).optional() });
const incompatible = () => new Error('antigravity_acp_incompatible');
const login = () => new Error('antigravity_login_required');

// agy acp uses newline-delimited JSON-RPC. A probe opens an empty session but never submits a prompt.
async function exchange(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal,
    input?: ConsultationInput) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close').catch(() => undefined);
  child.stdin.on('error', () => { /* A broken pipe closes the read loop. */ });
  let sessionId: string | undefined;
  let answer = '';
  let size = 0;
  let finished = false;
  let terminating: NodeJS.Timeout | undefined;
  const send = (frame: object) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  };
  function stop() {
    if (terminating) return;
    if (sessionId && !finished) send({ method: 'session/cancel', params: { sessionId } });
    child.stdin.end();
    // A successful agy turn may need several seconds to flush the session DB on Windows.
    terminating = setTimeout(() => child.kill('SIGKILL'), finished ? 6000 : 1500);
  }
  signal.addEventListener('abort', stop, { once: true });
  // Bound the whole transcript, including unterminated frames, command metadata and thought chunks.
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 1024 * 1024) child.kill('SIGKILL');
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stream = lines[Symbol.asyncIterator]();
  async function request(id: number, method: string, params: object) {
    signal.throwIfAborted();
    send({ id, method, params });
    for (;;) {
      const line = await stream.next();
      signal.throwIfAborted();
      if (line.done || size > 1024 * 1024) throw new Error('antigravity_incomplete');
      const frame = JSON.parse(line.value);
      if (frame?.jsonrpc !== '2.0') throw incompatible();
      if (frame.method) {
        if (frame.id !== undefined) {
          // No file, terminal or approval capabilities. Never continue an attempted action as a text answer.
          if (frame.method === 'session/request_permission') send({ id: frame.id, result: { outcome: { outcome: 'cancelled' } } });
          else send({ id: frame.id, error: { code: -32601, message: 'Unsupported client method' } });
          throw new Error('antigravity_unexpected_request');
        }
        if (frame.method !== 'session/update' || !sessionId || frame.params?.sessionId !== sessionId) continue;
        const update = frame.params.update;
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          throw new Error('antigravity_unexpected_tool');
        }
        if (method === 'session/prompt' && update?.sessionUpdate === 'agent_message_chunk') {
          if (update.content?.type !== 'text' || typeof update.content.text !== 'string') throw incompatible();
          answer += update.content.text;
        }
        continue;
      }
      if (frame.id !== id) throw incompatible();
      if (frame.error?.code === -32000) throw login();
      if (frame.error || !frame.result) throw new Error('antigravity_request_failed');
      return frame.result;
    }
  }
  try {
    const hello = await request(1, 'initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'tspd', version: '1' },
    });
    if (hello.protocolVersion !== 1 || !/^Antigravity\b/i.test(hello.agentInfo?.name)) throw incompatible();
    const opened = session.parse(await request(2, 'session/new', { cwd, mcpServers: [] }));
    sessionId = opened.sessionId;
    if (opened.models && !opened.models.currentModelId) throw login();
    if (input !== undefined) {
      // Quoted slashes must not expand into native slash commands. JSON decoding preserves the request.
      const text = modelInput(input).replaceAll('/', '\\u002f');
      const result = await request(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      if (result.stopReason !== 'end_turn') throw new Error('antigravity_incomplete');
      // A provider error can also arrive as plain text with end_turn. Never publish it as an Agent reply.
      answer = validAnswer(response.parse(JSON.parse(answer)).reply);
    }
    finished = true;
  } finally {
    stop();
    await closed;
    clearTimeout(terminating);
    lines.close();
    signal.removeEventListener('abort', stop);
  }
  signal.throwIfAborted();
  if (child.exitCode !== 0 || size > 1024 * 1024) throw new Error('antigravity_incomplete');
  return { answer, sessionId };
}

export async function openAntigravity(executable: string, check: AbortSignal, turn: () => AbortSignal) {
  const env = hostEnvironment();
  const script = /\.[cm]?js$/iu.test(executable);
  const command = script ? process.execPath : executable;
  const prefix = script ? [executable, 'acp'] : ['acp'];
  const help = await promisify(execFile)(command, [...prefix, '--help'],
    { env, signal: check, cwd: tmpdir(), windowsHide: true, maxBuffer: 128 * 1024 });
  const unsupported = { status: 'unsupported' as const, detail: '请升级 Antigravity CLI，需支持 agy acp 和隔离的只读会话。' };
  if (!requiredFlags.every(flag => (help.stdout + help.stderr).includes(flag))) return unsupported;
  async function run(signal: AbortSignal, input?: ConsultationInput, preserve = false) {
    signal.throwIfAborted();
    // agy resolves --gemini-dir under the user's home and --app-data-dir under that directory.
    // Even saved turns use a fresh config, never the user's MCP, hooks, plugins or current workspace.
    const root = await mkdtemp(path.join(homedir(), '.tsp-agy-'));
    try {
      const cwd = path.join(root, 'workspace');
      const agents = path.join(cwd, '.agents', 'agents');
      await mkdir(agents, { recursive: true, mode: 0o700 });
      await writeFile(path.join(agents, agent + '.md'), definition, { mode: 0o600, flag: 'wx' });
      const args = [...prefix, '--stdio', '--sandbox', '--include-default-customizations=false',
        '--agent', agent, '--gemini-dir', path.basename(root)];
      if (preserve) args.push('--app-data-dir', path.relative(root, path.join(homedir(), '.gemini', 'antigravity-cli')));
      return await exchange(command, args, env, cwd, signal, input);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
  try { await run(check); }
  catch (error) {
    if (error instanceof Error && error.message === 'antigravity_acp_incompatible') return unsupported;
    if (error instanceof Error && error.message === 'antigravity_login_required') {
      return { status: 'model_required' as const, detail: '请先运行 agy 登录 Antigravity CLI 并选好模型。' };
    }
    throw error;
  }
  const respond: Responder = async (content, mode, saved) => {
    const result = await run(turn(), content, mode === 'client');
    if (mode === 'client') saved?.(true, result.sessionId);
    return result.answer;
  };
  return { status: 'ready' as const, respond };
}
