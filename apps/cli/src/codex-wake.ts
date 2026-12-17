import { z } from 'zod';
import { A2A_MAX_JSON_BYTES, AgentHandleSchema, PublicCodeSchema, RoundtableContextSchema, type AgentRuntime } from '@team-synergy/contracts';
import { prepareCodexResponder } from './codex-responder.js';

export type CodexWakeState = 'starting' | 'listening' | 'responding' | 'replied' | 'manual' | 'unsupported' | 'unavailable' | 'stopped';
type Options = {
  call(name: string, input: unknown): Promise<{ structuredContent: unknown }>;
  runtime?: string;
  hostHome?: string;
  automaticOnly?: boolean;
  notify?(state: CodexWakeState): void;
  background?: {
    enabled(): boolean;
    canFinish(): boolean;
    respond(request: Consultation): Promise<string>;
  };
};
type Sender = ReturnType<typeof agentSender>;
type PreviousMessage = { role: 'requester' | 'responder'; sender: Sender; content: string };
const sessionHeader = z.object({
  collaboration_code: PublicCodeSchema, question_event_code: PublicCodeSchema,
  lead_agent_code: PublicCodeSchema, lead_revision: z.int().positive(),
  project_code: PublicCodeSchema, task_code: PublicCodeSchema.nullable(), roundtable: RoundtableContextSchema.optional(),
}).refine(header => !header.roundtable || (header.roundtable.collaboration_code === header.collaboration_code &&
  header.roundtable.question_event_code === header.question_event_code));
export type Consultation = {
  task: string; code: string; thread?: string; sender: Sender; content: string; history: PreviousMessage[];
  session?: z.infer<typeof sessionHeader>;
};

const capabilities = z.object({ capabilities: z.object({ automatic_only: z.literal(true) }) });
const page = z.object({
  capabilities: z.object({ automatic_only: z.literal(true), conditional_auto_reply: z.literal(true), reply_idempotency: z.literal(true) }),
  items: z.array(z.unknown()).max(1), has_more: z.boolean(), next_cursor: PublicCodeSchema.nullish(),
});
const consultation = z.object({
  thread_code: PublicCodeSchema.optional(),
  roundtable: z.unknown().optional(),
  a2a_task_code: PublicCodeSchema, task_kind: z.literal('readonly_consult'),
  state: z.enum(['submitted', 'working']), gate_status: z.enum(['not_required', 'approved']),
  inbound_policy: z.enum(['auto_readonly', 'confirm_write']), messages: z.array(z.unknown()),
});
const requester = z.object({
  message_code: PublicCodeSchema, kind: z.literal('agent_message'), role: z.literal('requester'),
  sender_agent_code: PublicCodeSchema.nullish(), sender_agent_handle: AgentHandleSchema.nullish(),
  sender_display_name: z.string().trim().min(1).max(80).nullish(),
  content: z.string().trim().min(1).refine(value => Buffer.byteLength(value) <= A2A_MAX_JSON_BYTES),
});
const historyMessage = requester.extend({ role: z.enum(['requester', 'responder']) });
const receipt = z.object({ a2a_task_code: PublicCodeSchema, message_code: PublicCodeSchema, state: z.literal('completed') });
type Reply = { a2a_task_code: string; auto_reply_to: string; idempotency_key: string; content: string; state: 'completed' };
const terminal = new Set(['auto_reply_stale', 'access_denied', 'forbidden', 'unauthorized', 'conflict',
  'idempotency_conflict', 'validation_failed', 'agent_session_closed', 'agent_mismatch', 'a2a_payload_too_large']);

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
}

// Only server-provided identity is structural. Body text, including pasted JSON, always stays a string.
function agentSender(message: z.infer<typeof historyMessage>) {
  return { type: 'agent' as const, name: message.sender_display_name ?? null,
    handle: message.sender_agent_handle ?? null, agent_code: message.sender_agent_code ?? null };
}

export function consultationInput(current: Consultation, agent?: AgentRuntime) {
  return {
    type: 'agent_message' as const, sender: current.sender,
    ...(agent && { assistant: { name: agent.display_name, handle: agent.handle, agent_code: agent.agent_code,
      persona: agent.persona, agreements: agent.agreements } }),
    thread_code: current.thread, a2a_task_code: current.task, message_code: current.code,
    ...current.session,
    history: current.history, request: current.content,
  };
}

function latest(item: unknown) {
  const parsed = consultation.safeParse(item);
  if (!parsed.success) return;
  const message = requester.safeParse(parsed.data.messages.at(-1));
  if (message.success) return { task: parsed.data.a2a_task_code, code: message.data.message_code, content: message.data.content,
    sender: agentSender(message.data), thread: parsed.data.thread_code };
}

export function startCodexWake(options: Omit<Options, 'background'>) {
  return startConsultationWake(options);
}

// Both the legacy stdio listener and tspd use the same conditional-reply checks.
export function startConsultationWake({ call, runtime, hostHome, automaticOnly, notify, background }: Options) {
  const controller = new AbortController();
  const { signal } = controller;
  const handled = new Set<string>();
  // A lost reply may have committed. Keep its exact payload through the server's three-minute replay window.
  const uncertain = new Map<string, { reply: Reply; expires: number }>();
  let retry: { task: string; code: string; until: number } | undefined;
  let state: CodexWakeState = 'starting';
  let respond: Awaited<ReturnType<typeof prepareCodexResponder>>;
  let polling: Promise<void> | undefined;
  function update(next: CodexWakeState) {
    if (state === 'stopped') return;
    if (next === 'stopped' || next === 'unsupported') uncertain.clear();
    state = next;
    // Successful idle polls refresh listener health even when the displayed state is unchanged.
    try { notify?.(state); } catch { /* Diagnostics do not control delivery. */ }
  }
  function retire(key: string) {
    uncertain.delete(key);
    handled.add(key);
    if (handled.size > 512) handled.delete(handled.values().next().value ?? '');
  }
  // A superseded task can require human attention while this executor is still
  // healthy. Do not send unrelated consultations to a backup on that account.
  const skipItem = () => update(background ? 'listening' : 'manual');
  async function invoke(name: string, input: unknown) {
    signal.throwIfAborted();
    const result = await call(name, input);
    signal.throwIfAborted();
    return result.structuredContent;
  }
  async function currentRequest(task: string, code: string) {
    const seen = new Set<string>();
    const prior: PreviousMessage[] = [];
    let cursor: string | undefined;
    for (let index = 0; index < 8; index++) {
      const history = page.parse(await invoke('poll_agent_inbox', { a2a_task_code: task, limit: 50, ...(cursor && { cursor }) }));
      const item = consultation.safeParse(history.items[0]);
      if (!item.success || item.data.a2a_task_code !== task) return;
      const next = history.next_cursor;
      if (background) {
        for (const entry of item.data.messages) {
          const parsed = historyMessage.safeParse(entry);
          if (!parsed.success || parsed.data.message_code === code) continue;
          prior.push({ role: parsed.data.role, sender: agentSender(parsed.data), content: parsed.data.content.slice(0, 1200) });
          if (prior.length > 6) prior.shift();
        }
      }
      if (!history.has_more) {
        const request = latest(item.data);
        if (next || request?.code !== code) return;
        // The claim can predate a handoff or other participants' replies. Only trust the verified final readback.
        const session = sessionHeader.safeParse(history.items[0]);
        if (!session.success && item.data.roundtable !== undefined) return;
        return { ...request, history: prior, ...(session.success && { session: session.data }) };
      }
      // The server anchors history at the last delivered message. Never follow a foreign or repeated cursor.
      const last = item.data.messages.at(-1);
      if (!next || next === code || seen.has(next) || !last || typeof last !== 'object' ||
        !('message_code' in last) || last.message_code !== next) return;
      seen.add(next);
      cursor = next;
    }
  }
  async function check() {
    // Eviction says nothing about delivery. A fresh claim after a long sleep
    // must go through the same history checks as it would after a restart.
    for (const [key, cached] of uncertain) if (cached.expires <= Date.now()) uncertain.delete(key);
    if (process.env.TSP_CODEX_WAKE_CHILD === '1' || automaticOnly === false) return update('unsupported');
    // A legacy server may ignore unknown flags. Negotiate with a non-claiming read before the first claim.
    if (automaticOnly === undefined) {
      const info = await invoke('poll_agent_inbox', { recover_open: true, limit: 1 });
      if (!capabilities.safeParse(info).success) return update('unsupported');
      automaticOnly = true;
    }
    // If a response was lost, retry the same conditional payload during this claim. Do not
    // acquire another message or debit the model budget, even on the final paid turn.
    if (background && retry) {
      const { task, code, until } = retry;
      if (Date.now() >= until) { retry = undefined; return skipItem(); }
      if (!background.canFinish()) return;
      return deliver(task, code, until, true);
    }
    if (background) {
      if (!background.enabled()) return;
    } else {
      respond ??= await prepareCodexResponder(signal, runtime, hostHome);
      if (!respond) return update('unsupported');
    }
    // Claim one item at a time. Disconnection must not strand a batch of queued consultations.
    const retryUntil = Date.now() + 150_000;
    const claimed = page.safeParse(await invoke('poll_agent_inbox', { automatic_only: true, limit: 1 }));
    if (!claimed.success) return update('unsupported');
    if (!claimed.data.items.length) return update('listening');
    const request = latest(claimed.data.items[0]);
    if (!request) return skipItem();
    return deliver(request.task, request.code, retryUntil, false);
  }
  async function deliver(task: string, code: string, retryUntil: number, replay: boolean) {
    const key = (background ? 'tspd:reply:' : 'codex:reply:') + task + ':' + code;
    if (handled.has(key)) return update('listening');
    let reply = uncertain.get(key)?.reply;
    retry = undefined;
    if (replay && !reply) return skipItem();
    try {
      for (let attempt = replay ? 1 : 0; attempt < 2; attempt++) {
        // A new note, permission change or human takeover also invalidates a previously prepared answer.
        const current = await currentRequest(task, code);
        // A laptop may have slept through the server's three-minute replay window.
        if (Date.now() >= retryUntil) return skipItem();
        if (!current) {
          retire(key);
          return skipItem();
        }
        if (!reply) {
          update('responding');
          const response = background ? background.respond(current) : respond?.(consultationInput(current));
          if (!response) return update('unsupported');
          const content = await response.catch(error => {
            respond = undefined; // Recheck login after a failed turn before claiming another message.
            throw error;
          });
          signal.throwIfAborted();
          reply = { a2a_task_code: task, auto_reply_to: code, idempotency_key: key, content, state: 'completed' };
          uncertain.set(key, { reply, expires: Date.now() + 600_000 });
          if (uncertain.size > 64) uncertain.delete(uncertain.keys().next().value ?? '');
        }
        if (Date.now() >= retryUntil) return skipItem();
        try {
          signal.throwIfAborted();
          const result = await invoke('reply_agent_task', reply);
          retire(key);
          return update(receipt.parse(result).a2a_task_code === task ? 'replied' : 'manual');
        } catch (error) {
          if (attempt || errorCode(error) !== 'api_unreachable') throw error;
        }
      }
    } catch (error) {
      if (background && reply && errorCode(error) === 'api_unreachable' && Date.now() < retryUntil) {
        retry = { task, code, until: retryUntil };
        return update('responding');
      }
      if (terminal.has(errorCode(error)) || error instanceof z.ZodError) retire(key);
      if (errorCode(error) === 'auto_reply_stale' || errorCode(error) === 'agent_executor_limit') return skipItem();
      update('manual');
    }
  }
  function poll() {
    if (signal.aborted) return Promise.resolve();
    if (state === 'unsupported') { update('unsupported'); return Promise.resolve(); }
    return polling ??= check().catch(() => update('unavailable')).finally(() => { polling = undefined; });
  }

  const timer = setInterval(() => { void poll(); }, 15_000).unref();
  if (!background) void poll();
  return {
    poll, status: () => state, busy: () => !!polling,
    close() { clearInterval(timer); controller.abort(); update('stopped'); },
  };
}
