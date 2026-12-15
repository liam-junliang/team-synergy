import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AgentHealth } from './agent-instance.js';

export const name = 'tsp-agent-dsh-wake';
export const inject = ['agents', 'agentDefaultModel', 'commands', 'skills', 'tools'];

interface DshContext { on(event: 'dispose', listener: () => Promise<void>): unknown }
type Config = { instance: string; memberHome: string };
type Result = { data?: unknown; error?: string };

// DSH owns the model and the isolated conversation. A separate JS runtime owns
// the local login and validates the binding before every inbox request.
export async function apply(ctx: DshContext, config: Config) {
  if (!/^[a-f0-9]{64}$/u.test(config.instance) || !path.isAbsolute(config.memberHome)) throw new Error('agent_instance_invalid');
  const { registerCollab } = await import(new URL('./collab-plugin/dsh-runtime.mjs', import.meta.url).href);
  const worker = new Worker(new URL('./agent-inbox-worker.js', import.meta.url), {
    env: { ...process.env, TSP_HOME: config.memberHome }, execArgv: [], workerData: { instance: config.instance },
  });
  const pending = new Map<number, (result: Result) => void>();
  let next = 0, closed = false;
  function finish() {
    closed = true;
    for (const done of pending.values()) done({ error: 'agent_inbox_closed' });
  }
  worker.on('message', ({ id, ...result }: Result & { id: number }) => pending.get(id)?.(result));
  worker.on('error', finish);
  const exited = new Promise<void>(resolve => worker.once('exit', () => { finish(); resolve(); }));
  async function callTool(name: string, input: unknown, signal?: AbortSignal) {
    if (closed) throw new Error('agent_inbox_closed');
    signal?.throwIfAborted();
    const id = ++next;
    return new Promise<unknown>((resolve, reject) => {
      const abort = () => pending.get(id)?.({ error: 'agent_inbox_aborted' });
      const timer = setTimeout(abort, 30000);
      pending.set(id, ({ data, error }) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        pending.delete(id);
        if (error) reject(Object.assign(new Error('agent_inbox_failed'), { code: error }));
        else resolve(data);
      });
      signal?.addEventListener('abort', abort, { once: true });
      worker.postMessage({ id, name, input });
    });
  }
  async function dispose() {
    if (!closed) worker.postMessage({ name: 'stop' });
    finish();
    const timer = setTimeout(() => void worker.terminate(), 2000);
    await exited;
    clearTimeout(timer);
  }
  try {
    await registerCollab(ctx, {}, {
      callTool, supportsAutomaticOnly: (signal: AbortSignal) => callTool('capabilities', {}, signal),
      report: (status: AgentHealth) => { if (!closed) worker.postMessage({ status }); },
      notify() { /* Keep task summaries out of the host logs. */ },
    });
    ctx.on('dispose', dispose);
  } catch (error) {
    await dispose();
    throw error;
  }
}
