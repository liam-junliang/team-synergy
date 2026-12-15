import { Readable } from 'node:stream';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { hashToken } from '@team-synergy/application';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { unreadAgentInboxCount } from '../a2a-messaging.js';
import { allSourcesMuted, wakeableSource } from '../agent-inbound-policy.js';
import { heartbeatAgent, probeNativeInboxes, type InboxProbe, type NativeCredential } from '../agent-identity.js';
import { unauthorized } from '../auth.js';
import { resolveRemoteMcpGrant } from '../remote-mcp-authorization.js';

const checkIntervalMs = 3_000;
const heartbeatIntervalMs = 45_000;
const joinWindowMs = 32;
const probeWindowMs = 24;
const maxProbeBatch = 64;

type Subscriber = { send(frame: string, inboxOnly: boolean): void; fail(error: unknown): void; close(): void };
type Channel = { subscribers: Set<Subscriber>; joining: Set<Subscriber>; wake?: () => void };
type ProbeRequest = {
  channel: Channel; code: string; hash: string;
  resolve(state: InboxProbe): void; reject(error: unknown): void;
};

// One short queue per server and credential kind. A query never supplies a result to a later batch.
function createProbeQueue(db: Db, kind: NativeCredential) {
  let pending: ProbeRequest[] = [];
  let timer: NodeJS.Timeout | undefined;
  let recovering = false;

  async function check(batch: ProbeRequest[]) {
    const active = batch.filter(request => {
      if (request.channel.subscribers.size) return true;
      request.resolve('idle');
      return false;
    });
    if (!active.length) return;
    const deadline = performance.now() + checkIntervalMs;
    try {
      const rows = await probeNativeInboxes(db, kind, active.map(request => request.hash));
      for (const request of active) {
        const row = rows.get(request.hash);
        if (row?.agentCode === request.code) request.resolve(row.inbox);
        else request.reject(new DomainError('unauthorized', '分身会话已失效'));
      }
    } catch (error) {
      // Retry one failing batch serially. A wider outage must not fill the pool with retries.
      if (recovering || active.length === 1) {
        for (const request of active) request.reject(error);
        return;
      }
      recovering = true;
      try {
        for (const request of active) {
          if (performance.now() >= deadline) request.reject(error);
          else await check([request]);
        }
      } finally {
        recovering = false;
      }
    }
  }

  function flush() {
    clearTimeout(timer);
    const batch = pending;
    pending = [];
    void check(batch);
  }

  return (channel: Channel, code: string, hash: string, immediate: boolean) => new Promise<InboxProbe>((resolve, reject) => {
    pending.push({ channel, code, hash, resolve, reject });
    if (immediate || pending.length >= maxProbeBatch) flush();
    else if (pending.length === 1) timer = setTimeout(flush, probeWindowMs).unref();
  });
}

function waitForCheck(channel: Channel, ms: number) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(wake, Math.ceil(ms)).unref();
    function wake() {
      clearTimeout(timer);
      channel.wake = undefined;
      resolve();
    }
    channel.wake = wake;
  });
}

function subscribe(reply: FastifyReply, channel: Channel, onEmpty: () => void) {
  const reconnectOnInboxOnly = reply.request.headers['x-tsp-inbox-policy'] === 'reconnect';
  const stream = new Readable({ highWaterMark: 1, read() {} });
  const ready = new Promise<void>((resolve, reject) => {
    function detach() {
      if (!channel.subscribers.delete(subscriber)) return;
      channel.joining.delete(subscriber);
      reply.raw.off('close', close);
      stream.off('close', close);
      if (!channel.subscribers.size) onEmpty();
    }
    function close() {
      detach();
      stream.destroy();
      if (!reply.raw.destroyed) reply.raw.destroy();
      resolve();
    }
    function finish() {
      detach();
      if (reply.raw.writableNeedDrain || stream.readableLength) close();
      else stream.push(null);
    }
    const subscriber: Subscriber = {
      close,
      send(frame, inboxOnly) {
        // Auto-discovered clients switch back to polling. Ordinary streams keep the same wire format.
        if (inboxOnly && reconnectOnInboxOnly) {
          finish();
          resolve();
          return;
        }
        // Only wake hints are dropped. Messages remain in PostgreSQL until claimed by an inbox poll.
        if (reply.raw.writableNeedDrain || stream.readableLength) return;
        stream.push(frame);
        resolve();
      },
      fail(error) {
        reject(error);
        finish();
      },
    };
    reply.raw.once('close', close);
    stream.once('close', close);
    channel.subscribers.add(subscriber);
    channel.joining.add(subscriber);
    if (channel.joining.size === 1) channel.wake?.();
  });
  return { stream, ready };
}

export function registerAgentInboxEvents(app: FastifyInstance, db: Db, resourceUrl?: string) {
  // One loop per exact credential in this server. A new client waits for a fresh check, never a cached result.
  const channels = new Map<string, Channel>();
  const probes = { inbound: createProbeQueue(db, 'inbound'), derived: createProbeQueue(db, 'derived') };
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    for (const channel of channels.values()) {
      for (const subscriber of channel.subscribers) subscriber.close();
    }
  });

  async function publish(channel: Channel, code: string, token: string, hash: string, kind?: NativeCredential) {
    let nextHeartbeat = 0;
    let nextCheck = 0;
    try {
      while (channel.subscribers.size) {
        const remaining = nextCheck - performance.now();
        if (remaining > 0 && !channel.joining.size) {
          await waitForCheck(channel, remaining);
          continue;
        }
        // Coalesce newly authenticated clients without moving the periodic deadline for existing clients.
        if (remaining > 0) await waitForCheck(channel, Math.min(joinWindowMs, remaining));
        const periodic = performance.now() >= nextCheck;
        const audience = Array.from(periodic ? channel.subscribers : channel.joining);
        if (!audience.length) continue;
        // Connections established while this query is in flight need a newer authorization snapshot.
        const canProbe = periodic && !channel.joining.size && Date.now() < nextHeartbeat;
        channel.joining.clear();
        const probe = kind && canProbe ? await probes[kind](channel, code, hash, channels.size === 1) : 'pending';
        if (!channel.subscribers.size) return;
        const state = probe === 'pending' ? await db.transaction(async tx => {
          const current = await resolveRemoteMcpGrant(tx, token, resourceUrl);
          if (!current || current.agentCode !== code) throw new DomainError('unauthorized', '分身会话已失效');
          if (Date.now() >= nextHeartbeat) {
            await heartbeatAgent(tx, current, code, token);
            nextHeartbeat = Date.now() + heartbeatIntervalMs;
          }
          // Probe the inbox index before resolving project access. Positive counts always use the full ACL.
          const { registeredAgents: agents, a2aTasks: tasks } = schema;
          const [snapshot] = await tx.select({ id: tasks.id, muted: allSourcesMuted }).from(agents)
            .leftJoin(tasks, and(eq(tasks.target_agent_id, agents.id), wakeableSource(), eq(tasks.unread_by_target, true)))
            .where(eq(agents.code, code)).limit(1);
          if (snapshot?.muted) return 'inbox_only';
          return snapshot?.id ? unreadAgentInboxCount(tx, current, true) : 0;
        }) : probe;
        const frame = typeof state === 'number' && state > 0
          ? 'event: inbox\ndata: ' + JSON.stringify({ unread_count: state }) + '\n\n' : ': keepalive\n\n';
        if (periodic) nextCheck = performance.now() + checkIntervalMs;
        for (const subscriber of audience) {
          if (!channel.subscribers.has(subscriber)) continue;
          try { subscriber.send(frame, state === 'inbox_only'); } catch { subscriber.close(); }
        }
      }
    } catch (error) {
      if (!channel.subscribers.size) return;
      if (!(error instanceof DomainError)) app.log.warn('Agent inbox event stream interrupted');
      for (const subscriber of channel.subscribers) subscriber.fail(error);
    }
  }

  for (const prefix of ['', '/api']) {
    app.get<{ Params: { agent_code: string } }>(prefix + '/a2a/agents/:agent_code/inbox/events', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const code = request.params.agent_code;
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
      if (!request.agentGrant || !token) return unauthorized(reply);
      if (request.agentGrant.managedScope?.read_only) return reply.code(403).send({ ok: false, error: { code: 'forbidden', message: '只读分身连接仅可查看项目分身目录' } });
      if (request.agentGrant.agentCode !== code) return reply.code(403).send({ ok: false, error: { code: 'forbidden', message: '只能订阅当前分身的收件箱' } });
      if (closing || reply.raw.destroyed) return reply.code(503).send();
      const hash = hashToken(token);
      const key = code + ':' + hash;
      const channel: Channel = channels.get(key) ?? { subscribers: new Set(), joining: new Set() };
      const { stream, ready } = subscribe(reply, channel, () => {
        channels.delete(key);
        channel.wake?.();
      });
      if (channel.subscribers.size === 1) {
        channels.set(key, channel);
        const kind = request.agentGrant.credentialKind;
        void publish(channel, code, token, hash, kind === 'inbound' || kind === 'derived' ? kind : undefined);
      }
      try {
        await ready;
        if (closing || reply.raw.destroyed) return reply.code(503).send();
        return reply.header('X-Accel-Buffering', 'no').type('text/event-stream').send(stream);
      } catch (error) {
        if (error instanceof DomainError) return unauthorized(reply);
        throw error;
      }
    });
  }
}
