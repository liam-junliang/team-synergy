import { parentPort, workerData } from 'node:worker_threads';
import { DomainError } from '@team-synergy/domain';
import { selectedAgent } from './agent-persona.js';
import { instanceHealth, instanceOptions, type AgentHealth } from './agent-instance.js';
import { readAuthConfig } from './auth-store.js';
import { createCollaborationSession } from './collaboration-session.js';

if (!parentPort) throw new Error('agent_inbox_worker_required');
const port = parentPort;
const selected = selectedAgent(readAuthConfig, workerData.instance);
const host = selected.choice.instance;
if (!host?.wake || host.harness !== 'dsh' || host.readOnly) throw new Error('agent_wake_disabled');
const health = instanceHealth(selected, 'wake');
let session: Awaited<ReturnType<typeof createCollaborationSession>> | undefined;
let starting: ReturnType<typeof connect> | undefined;
async function connect() {
  if (!(await selected.runtime()).project_bound) throw new Error('agent_project_unbound');
  session = await createCollaborationSession(selected.choice.handle, instanceOptions(selected), selected, { wake: 'starting' });
  return session;
}

function currentSession() {
  return session ?? (starting ??= connect().finally(() => { starting = undefined; }));
}

async function handle(name: string, input: Record<string, unknown>) {
  selected.check();
  const current = await currentSession();
  if (name === 'capabilities') return current.automaticOnly;
  // The local responder can review a request and submit only a conditional
  // reply. It never receives the parent device credentials or a general tool API.
  if (name === 'poll_agent_inbox' && (input.automatic_only === true || input.recover_open === true || input.a2a_task_code) ||
      name === 'reply_agent_task' && current.automaticOnly && input.auto_reply_to && input.idempotency_key) {
    return (await current.call(name, input)).structuredContent;
  }
  throw new DomainError('access_denied', '未启用该协作操作。');
}

port.on('message', async ({ id, name, input, status }: {
  id: number; name: string; input: Record<string, unknown>; status?: AgentHealth;
}) => {
  if (status) {
    health.report(status);
    if (status !== 'online' && status !== 'offline' && status !== 'stopped') {
      try { (await currentSession()).setWakeStatus(status); }
      catch { health.report('unavailable'); }
    }
    return;
  }
  if (name === 'stop') {
    session?.close();
    health.report('stopped');
    port.close();
    return;
  }
  try {
    const data = await handle(name, input);
    port.postMessage({ id, data });
  } catch (error) {
    health.report('unavailable');
    port.postMessage({ id, error: error instanceof DomainError ? error.code : 'agent_inbox_unavailable' });
  }
});
