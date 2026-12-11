import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { unreadAgentInboxCount } from '../a2a-messaging.js';
import { heartbeatAgent } from '../agent-identity.js';
import { unauthorized } from '../auth.js';
import { resolveRemoteMcpGrant } from '../remote-mcp-authorization.js';

const checkIntervalMs = 3_000;
const heartbeatIntervalMs = 45_000;

export function registerAgentInboxEvents(app: FastifyInstance, db: Db, resourceUrl?: string) {
  const streams = new Set<() => void>();
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    for (const close of streams) close();
  });
  for (const prefix of ['', '/api']) {
    app.get<{ Params: { agent_code: string } }>(prefix + '/a2a/agents/:agent_code/inbox/events', async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const code = request.params.agent_code;
      const token = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
      if (!request.agentGrant || !token) return unauthorized(reply);
      if (request.agentGrant.agentCode !== code) return reply.code(403).send({ ok: false, error: { code: 'forbidden', message: '只能订阅当前分身的收件箱' } });
      const controller = new AbortController();
      const { signal } = controller;
      const close = () => {
        if (!reply.raw.destroyed) reply.raw.destroy();
        stop();
      };
      const stop = () => {
        streams.delete(close);
        controller.abort();
      };
      let nextHeartbeat = 0;

      async function checkUnread() {
        return db.transaction(async tx => {
          const current = await resolveRemoteMcpGrant(tx, token, resourceUrl);
          if (!current || current.agentCode !== code) throw new DomainError('unauthorized', '分身会话已失效');
          if (Date.now() >= nextHeartbeat) {
            await heartbeatAgent(tx, current, code, token);
            nextHeartbeat = Date.now() + heartbeatIntervalMs;
          }
          const [agent] = await tx.select({ policy: schema.registeredAgents.inbound_policy }).from(schema.registeredAgents)
            .where(eq(schema.registeredAgents.code, code)).limit(1);
          return !agent || agent.policy === 'inbox_only' ? 0 : unreadAgentInboxCount(tx, current);
        });
      }

      async function* frames(firstCount: number) {
        let count = firstCount;
        try {
          while (!signal.aborted) {
            // Wake hints carry no message data or acknowledgement. A reconnect checks the durable inbox again.
            yield count > 0 ? 'event: inbox\ndata: ' + JSON.stringify({ unread_count: count }) + '\n\n' : ': keepalive\n\n';
            await delay(checkIntervalMs, undefined, { signal, ref: false });
            count = await checkUnread();
          }
        } catch (error) {
          if (!signal.aborted && !(error instanceof DomainError)) request.log.warn('Agent inbox event stream interrupted');
        } finally {
          streams.delete(close);
          reply.raw.off('close', stop);
        }
      }

      try {
        const count = await checkUnread();
        if (closing || reply.raw.destroyed) return reply.code(503).send();
        streams.add(close);
        reply.raw.once('close', stop);
        return reply.header('X-Accel-Buffering', 'no').type('text/event-stream').send(Readable.from(frames(count), { signal }));
      } catch (error) {
        if (error instanceof DomainError) return unauthorized(reply);
        throw error;
      }
    });
  }
}
