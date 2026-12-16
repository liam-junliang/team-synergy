import { AgentExecutorRoleSchema, AgentWakeStatusSchema } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { z } from 'zod';
import { instanceOptions } from './agent-instance.js';
import { recordUsage, usageToday, type BackgroundBinding } from './collab-bindings.js';
import { openExecutor } from './collab-executors.js';
import { createCollaborationSession } from './collaboration-session.js';
import { consultationInput, startConsultationWake, type Consultation } from './codex-wake.js';

// Only the host's local history locator can be shown by doctor. No credentials,
// platform session identifiers, prompts, answers, or raw errors enter the snapshot.
const conversationId = z.union([z.uuid(), z.string().regex(/^session-[0-9a-f-]{36}$/u), z.string().regex(/^ses_[a-zA-Z0-9]{8,60}$/u)]);
export const listenerHealth = z.strictObject({
  generation: z.uuid(), online: z.boolean(), role: AgentExecutorRoleSchema.optional(),
  state: z.enum(['ready', 'standby', 'paused']).optional(),
  wake: AgentWakeStatusSchema,
  sessionHistory: z.enum(['ephemeral', 'requested', 'saved', 'not_saved', 'unconfirmed']).optional(),
  clientConversation: conversationId.optional(),
  protocol: z.string().regex(/^[a-z-]{1,40}$/u).optional(),
  issue: z.string().regex(/^[a-z_]{1,64}$/u).optional(), heartbeat: z.iso.datetime().optional(),
});
type Health = z.infer<typeof listenerHealth>;
type Session = Awaited<ReturnType<typeof createCollaborationSession>>;

function problem(error: unknown) {
  return error instanceof DomainError && /^[a-z_]{1,64}$/u.test(error.code) ? error.code : 'agent_executor_unavailable';
}

export function startBinding(selected: BackgroundBinding, changed: () => void) {
  const { choice, host, dailyLimit: limit } = selected;
  const health: Health = { generation: choice.id, online: false, wake: 'starting' };
  let session: Session | undefined;
  let listener: ReturnType<typeof startConsultationWake> | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  let responder: Awaited<ReturnType<typeof openExecutor>>['respond'];
  let stopped = false;
  let busy: Promise<void> | undefined;
  let retryAt = Infinity;
  let backoff = 10_000;
  let lastProbe = 0;
  const limited = () => usageToday(selected).charged.length >= limit;
  const allowed = () => !signal.aborted && health.online && health.state === 'ready';
  // A backup may become standby while its existing claim is still valid. The platform checks the lease on commit.
  const canFinish = () => !signal.aborted && health.online && (health.state === 'ready' || health.state === 'standby');
  const report = () => { if (!stopped) changed(); };

  function failure(error: unknown) {
    if (signal.aborted) return;
    health.issue = problem(error);
    health.online = false;
    health.wake = 'unavailable';
    session?.setWakeStatus('unavailable');
    if (health.issue === 'unauthorized') return revoked();
    retryAt = Date.now() + backoff;
    backoff = Math.min(backoff * 2, 120_000);
    report();
  }

  function revoked() {
    controller.abort();
    listener?.close();
    health.online = false;
    health.wake = 'stopped';
    health.issue = 'unauthorized';
    report();
  }

  async function retire() {
    listener?.close();
    listener = undefined;
    controller.abort();
    const previous = session;
    session = undefined;
    await previous?.retire().catch(() => {}); // A disconnected session also ages out on the server.
  }

  async function activate() {
    retryAt = Infinity;
    signal.throwIfAborted();
    selected.check();
    const runtime = await selected.runtime();
    if (!runtime.project_bound) throw new DomainError('agent_project_unbound', '请核对项目共享。');
    signal.throwIfAborted();
    const executor = await openExecutor(host.harness, signal, host.runtime, host.home, host.background?.openCodeDb);
    signal.throwIfAborted();
    lastProbe = Date.now();
    health.protocol = executor.protocol;
    health.issue = undefined;
    health.wake = limited() ? 'limit_reached' : executor.status === 'ready' ? 'listening' : executor.status;
    responder = executor.respond;
    const wake = health.wake;
    // Recheck local capabilities in place. Re-deriving on a timer would transiently hand a healthy preferred route to a backup.
    const connection = session ?? await createCollaborationSession(choice.handle, instanceOptions(selected), selected, {
      wake, revoked, inbox: () => { if (allowed()) void listener?.poll(); },
      route(state, role) {
        if (signal.aborted) return;
        const previous = health.state;
        health.state = state;
        health.role = role;
        if (previous !== state && state === 'ready') queueMicrotask(() => { void listener?.poll(); });
      },
      health(state) {
        if (signal.aborted) return;
        health.online = state === 'online';
        if (health.online) {
          health.heartbeat = new Date().toISOString();
          backoff = 10_000;
        }
        report();
      },
    });
    if (signal.aborted) return connection.retire();
    session = connection;
    connection.setWakeStatus(wake);
    report();
    if (!responder || health.wake === 'limit_reached') return;
    if (listener && listener.status() !== 'unsupported') return;
    listener?.close();
    const background = {
      enabled: () => !busy && !!responder && allowed() && retryAt === Infinity && !limited(),
      canFinish,
      async respond(request: Consultation) {
        const agent = await selected.runtime();
        signal.throwIfAborted();
        if (!agent.project_bound || !canFinish() || !responder) throw new DomainError('auto_reply_stale', '当前执行器无权继续应答。');
        // Limit context to the validated history of this task. Do not hydrate memory or run skills from a consultation.
        const mode = agent.wake_session_mode ?? 'ephemeral';
        recordUsage(selected, request);
        health.sessionHistory = mode === 'client' ? 'requested' : 'ephemeral';
        health.clientConversation = undefined;
        try {
          return await responder(consultationInput(request, agent), mode, (saved, id) => {
            health.clientConversation = saved ? conversationId.safeParse(id).data : undefined;
            health.sessionHistory = !saved ? 'not_saved' : health.clientConversation ? 'saved' : 'unconfirmed';
          });
        } finally {
          if (health.sessionHistory === 'requested') health.sessionHistory = 'unconfirmed';
        }
      },
    };
    listener = startConsultationWake({
      background, automaticOnly: connection.automaticOnly,
      async call(name, input) {
        // A missed heartbeat during generation is a transient outage. Retain the same reply until the lease expires.
        if (!signal.aborted && !health.online) throw new DomainError('api_unreachable', '等待平台重新连接。');
        if (!canFinish()) throw new DomainError('auto_reply_stale', '当前执行器未获选。');
        return connection.call(name, input);
      },
      notify(state) {
        if (signal.aborted || state === 'stopped') return;
        let exhausted;
        try {
          if (state === 'replied') recordUsage(selected);
          exhausted = state !== 'responding' && limited();
        } catch (error) { return failure(error); }
        health.wake = exhausted ? 'limit_reached' : state === 'replied' ? 'listening' : state;
        connection.setWakeStatus(health.wake);
        if (!exhausted && (state === 'unavailable' || state === 'unsupported' || state === 'manual')) {
          retryAt = Date.now() + 30_000;
        }
        report();
      },
    });
  }

  function tick() {
    if (busy || signal.aborted || listener?.busy() || health.wake === 'responding') return;
    if (health.wake === 'limit_reached') {
      try { if (!limited()) retryAt = 0; }
      catch (error) { return failure(error); }
    }
    // A failed probe already scheduled its next attempt. Scanning the registry must not reset its backoff.
    if (session && retryAt === Infinity && health.wake !== 'limit_reached' &&
        Date.now() - lastProbe >= (responder ? 15 : 1) * 60_000) retryAt = 0;
    if (Date.now() < retryAt) return;
    busy = activate().catch(failure).finally(() => { busy = undefined; void listener?.poll(); });
  }

  retryAt = 0;
  tick();
  return {
    health, tick,
    async close() {
      stopped = true;
      await retire();
      await busy;
    },
  };
}
