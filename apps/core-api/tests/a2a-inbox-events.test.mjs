import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setImmediate } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { hashToken } from '@team-synergy/application';
import { schema } from '@team-synergy/persistence';
import { registerAuthMiddleware } from '../dist/auth.js';
import { deriveAgentSession } from '../dist/agent-identity.js';
import { createRemoteMcpGrant } from '../dist/remote-mcp-authorization.js';
import { registerAgentInboxEvents } from '../dist/routes/agent-inbox-events.js';
import { closeTestDb, insertProject, insertProjectMember, insertTeam, insertUser, openTestDb } from './test-db.mjs';

const unread = 'event: inbox\ndata: {"unread_count":1}';
const idle = ': keepalive';

async function fixture(t) {
  const db = await openTestDb(), app = Fastify();
  t.after(async () => { await app.close(); await closeTestDb(db); });
  const user = await insertUser(db, { account: 'stream', display_name: 'Stream', created_at: new Date().toISOString() });
  const token = 'tsp_agent_' + randomBytes(32).toString('hex');
  const [agent] = await db.insert(schema.registeredAgents).values({ principal_id: user.id, handle: '@stream', handle_key: 'stream',
    display_name: 'Stream', inbound_token_hash: hashToken(token) }).returning();
  const [thread] = await db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'private',
    owner_principal_id: user.id, title: 'Private consultation' }).returning();
  const [task] = await db.insert(schema.a2aTasks).values({ a2a_task_id: randomUUID(), thread_id: thread.id,
    requester_principal_id: user.id, requester_agent_id: agent.id, target_principal_id: user.id, target_agent_id: agent.id,
    task_kind: 'write_delegation', gate_status: 'approved' }).returning();
  const restricted = await db.transaction(tx => createRemoteMcpGrant(tx, {
    principalId: user.id, projectCode: null, projectId: null, agentId: agent.id, agentCode: agent.code, name: 'Reader',
    allowTaskWrite: false, allowPersonalMemory: false, allowWorkspaceWrite: false,
  }));

  const metrics = { checks: 0, probes: 0, reads: [], stalled: new Set(), failed: new Set(), writes: new Map() };
  registerAuthMiddleware(app, db);
  app.addHook('preHandler', async (request, reply) => {
    const id = request.headers['x-test-client'];
    reply.raw.once('close', () => metrics.closed?.(id));
    const write = reply.raw.write.bind(reply.raw);
    reply.raw.write = (...args) => {
      if (metrics.failed.delete(id)) throw new Error('fixture socket failed');
      metrics.writes.set(id, (metrics.writes.get(id) ?? 0) + 1);
      return write(...args);
    };
    // Exercise a socket whose HTTP writer has signalled backpressure without filling OS buffers.
    Object.defineProperty(reply.raw, 'writableNeedDrain', { get: () => metrics.stalled.has(id) });
    await metrics.admitted?.(id);
  });
  registerAgentInboxEvents(app, {
    select(...values) {
      metrics.probes++;
      const selection = db.select(...values);
      if (!metrics.afterProbe && !metrics.beforeProbe) return selection;
      return {
        from(table) {
          const query = selection.from(table);
          const execute = query.execute.bind(query);
          query.execute = async (...args) => {
            await metrics.beforeProbe?.(query.toSQL().params.filter(value => /^[a-f0-9]{64}$/.test(value)));
            const result = await execute(...args);
            await metrics.afterProbe?.();
            return result;
          };
          return query;
        },
      };
    },
    async transaction(run, ...args) {
      const index = metrics.checks++;
      if (metrics.beforeCheck) await metrics.beforeCheck();
      const result = await db.transaction(tx => {
        const select = tx.select.bind(tx);
        metrics.reads[index] = 0;
        tx.select = (...values) => {
          metrics.reads[index]++;
          return select(...values);
        };
        return run(tx);
      }, ...args);
      await metrics.afterCheck?.();
      return result;
    },
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  async function connect(id, key = token, prefix = '', reconnect = false, code = agent.code) {
    const request = get(origin + prefix + '/a2a/agents/' + code + '/inbox/events', {
      agent: false, headers: {
        authorization: 'Bearer ' + key, 'x-test-client': id,
        ...(reconnect ? { 'X-TSP-Inbox-Policy': 'reconnect' } : {}),
      },
    });
    const [response] = await once(request, 'response');
    assert.equal(response.statusCode, 200);
    const iterator = response.iterator();
    let text = '';
    return {
      close: () => response.destroy(),
      async frame() {
        while (!text.includes('\n\n')) {
          const { value, done } = await iterator.next();
          if (done) return null;
          text += value.toString();
        }
        const end = text.indexOf('\n\n');
        const frame = text.slice(0, end);
        text = text.slice(end + 2);
        return frame;
      },
    };
  }
  const setUnread = flag => db.update(schema.a2aTasks).set({ unread_by_target: flag }).where(eq(schema.a2aTasks.id, task.id));
  async function peer(name) {
    const owner = await insertUser(db, { account: name, display_name: name, created_at: new Date().toISOString() });
    const key = 'tsp_agent_' + randomBytes(32).toString('hex');
    const [row] = await db.insert(schema.registeredAgents).values({ principal_id: owner.id, handle: '@' + name, handle_key: name,
      display_name: name, inbound_token_hash: hashToken(key) }).returning();
    return { ...row, token: key };
  }
  // Line up the first periodic deadlines only after the independent initial transactions have returned to the pool.
  async function connectTogether(entries) {
    const ready = Promise.withResolvers();
    let remaining = entries.length;
    metrics.afterCheck = () => {
      if (!--remaining) ready.resolve();
      return ready.promise;
    };
    const streams = await Promise.all(entries.map(([name, row, reconnect]) => connect(name, row?.token, '', reconnect, row?.code)));
    metrics.afterCheck = undefined;
    assert.deepEqual(await Promise.all(streams.map(stream => stream.frame())), entries.map(() => idle));
    assert.equal(metrics.checks, entries.length);
    assert.equal(metrics.probes, 0);
    return streams;
  }
  return { db, app, metrics, restricted, connect, connectTogether, peer, setUnread, user, agent };
}

test('native batch keeps project visibility, policy, changed identity and a mid-query disconnect separate', { timeout: 16_000 }, async t => {
  const f = await fixture(t);
  await f.setUnread(false);
  const target = await f.peer('target'), muted = await f.peer('muted'), moved = await f.peer('moved'), quiet = await f.peer('quiet');
  const replacement = await f.peer('replacement');
  const [leaving, receiving, plugin, invalid, other] = await f.connectTogether([
    ['leaving'], ['receiving', target], ['plugin', muted, true], ['invalid', moved], ['other', quiet],
  ]);
  const created_at = new Date().toISOString();
  const team = await insertTeam(f.db, { name: 'Team', created_at });
  for (const name of ['Shared', 'Withdrawn']) {
    const project = await insertProject(f.db, { team_id: team.id, name, created_at });
    await insertProjectMember(f.db, { principal_id: target.principal_id, project_id: project.id, role: 'member', display_name: 'Target', created_at });
    await f.db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: target.id, created_by: target.principal_id,
      enabled: name === 'Shared' });
    const [thread] = await f.db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'public',
      owner_principal_id: f.user.id, project_id: project.id, title: name }).returning();
    await f.db.insert(schema.a2aTasks).values({ a2a_task_id: randomUUID(), thread_id: thread.id,
      requester_principal_id: f.user.id, requester_agent_id: f.agent.id, target_principal_id: target.principal_id, target_agent_id: target.id,
      task_kind: 'readonly_consult', gate_status: 'not_required' });
  }
  await f.setUnread(true);
  await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, muted.id));
  await f.db.update(schema.registeredAgents).set({ inbound_token_hash: null }).where(eq(schema.registeredAgents.id, moved.id));
  await f.db.update(schema.registeredAgents).set({ inbound_token_hash: hashToken(moved.token) }).where(eq(schema.registeredAgents.id, replacement.id));
  const captured = Promise.withResolvers(), release = Promise.withResolvers(), closed = Promise.withResolvers(), admitted = Promise.withResolvers();
  f.metrics.afterProbe = () => { captured.resolve(); return release.promise; };
  f.metrics.closed = id => { if (id === 'leaving') closed.resolve(); };
  f.metrics.admitted = id => { if (id === 'later') admitted.resolve(); };
  let later;
  try {
    await captured.promise;
    leaving.close();
    await closed.promise;
    await f.db.update(schema.registeredAgents).set({ inbound_policy: 'inbox_only' }).where(eq(schema.registeredAgents.id, quiet.id));
    later = f.connect('later', quiet.token, '/api', true, quiet.code);
    await admitted.promise;
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    release.resolve();
  }
  assert.deepEqual(await Promise.all([receiving.frame(), plugin.frame(), invalid.frame(), other.frame()]), [unread, null, null, idle]);
  assert.equal(await (await later).frame(), null, 'a late subscriber must use the new policy instead of the in-flight snapshot');
  assert.equal(f.metrics.checks, 7, 'only the connected target with unread messages and the later join need fresh checks');
  assert.equal(f.metrics.probes, 1, 'five concurrent native deadlines should use one SQL statement');
});

test('native batch groups by credential kind and keeps distinct sessions of one agent separate', { timeout: 16_000 }, async t => {
  const f = await fixture(t);
  await f.setUnread(false);
  const deviceKey = randomBytes(32).toString('hex');
  await f.db.insert(schema.devices).values({ principal_id: f.user.id, device_name: 'CLI',
    credential_hash: hashToken(deviceKey), created_at: new Date().toISOString() });
  const sessions = [];
  for (let index = 0; index < 3; index++) sessions.push(await deriveAgentSession(f.db, deviceKey, { handle: '@stream' }));
  const clients = await f.connectTogether([['direct'], ...sessions.map(session => [session.session_code, { token: session.session_token }])]);
  await f.db.update(schema.agentDerivedSessions).set({ revoked_at: new Date() }).where(eq(schema.agentDerivedSessions.code, sessions[0].session_code));
  await f.db.update(schema.agentDerivedSessions).set({ expires_at: new Date() }).where(eq(schema.agentDerivedSessions.code, sessions[1].session_code));
  assert.deepEqual(await Promise.all(clients.map(client => client.frame())), [idle, null, null, idle]);
  assert.equal(f.metrics.checks, 4);
  assert.equal(f.metrics.probes, 2, 'one inbound and one derived SQL statement');
});

test('native batch retries a failed statement once per active credential without ending healthy streams', { timeout: 16_000 }, async t => {
  const f = await fixture(t);
  await f.setUnread(false);
  const broken = await f.peer('broken'), healthy = await f.peer('healthy');
  const clients = await f.connectTogether([['first'], ['broken', broken], ['healthy', healthy]]);
  const widths = [];
  let active = 0, peak = 0;
  f.metrics.beforeProbe = async hashes => {
    widths.push(hashes.length);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (hashes.includes(hashToken(broken.token))) throw new Error('fixture failed to probe this credential');
  };
  assert.deepEqual(await Promise.all(clients.map(client => client.frame())), [idle, null, idle]);
  assert.deepEqual(widths, [3, 1, 1, 1]);
  assert.equal(peak, 1, 'a failed batch must not fan out concurrent retries');
  assert.equal(f.metrics.checks, 3);
});

test('stream counts exclude muted origins without disconnecting the other origin', { timeout: 16_000 }, async t => {
  const f = await fixture(t);
  const setPolicy = (same, other) => f.db.update(schema.registeredAgents)
    .set({ same_account_inbound_policy: same, other_account_inbound_policy: other }).where(eq(schema.registeredAgents.id, f.agent.id));
  await f.setUnread(true);
  await setPolicy('inbox_only', 'auto_readonly');
  const stream = await f.connect('split', undefined, '', true);
  try {
    assert.equal(await stream.frame(), idle);
    const peer = await f.peer('external');
    const created_at = new Date().toISOString();
    const team = await insertTeam(f.db, { name: 'Team', created_at });
    const project = await insertProject(f.db, { team_id: team.id, name: 'Shared', created_at });
    await insertProjectMember(f.db, { principal_id: f.user.id, project_id: project.id, role: 'member', display_name: 'Target', created_at });
    await f.db.insert(schema.projectAgentBindings).values({ project_id: project.id, agent_id: f.agent.id, created_by: f.user.id });
    const [thread] = await f.db.insert(schema.a2aThreads).values({ a2a_context_id: randomUUID(), visibility: 'public',
      owner_principal_id: peer.principal_id, project_id: project.id, title: 'External' }).returning();
    await f.db.insert(schema.a2aTasks).values({ a2a_task_id: randomUUID(), thread_id: thread.id,
      requester_principal_id: peer.principal_id, requester_agent_id: peer.id, target_principal_id: f.user.id, target_agent_id: f.agent.id,
      task_kind: 'readonly_consult', gate_status: 'not_required' });
    assert.equal(await stream.frame(), unread, 'only the external task should count');
    await setPolicy('confirm_write', 'inbox_only');
    await f.setUnread(false);
    assert.equal(await stream.frame(), idle, 'the external task remains unread but muted');
    await f.setUnread(true);
    assert.equal(await stream.frame(), unread, 'only the approved local task should count');
  } finally { stream.close(); }
});

test('automatic streams end on inbox_only while existing clients sharing the token stay connected', { timeout: 18_000 }, async t => {
  const f = await fixture(t);
  const setPolicy = policy => f.db.update(schema.registeredAgents).set({ inbound_policy: policy }).where(eq(schema.registeredAgents.id, f.agent.id));
  await f.setUnread(false);
  const legacy = await f.connect('legacy');
  const plugin = await f.connect('plugin', undefined, '/api', true);
  assert.deepEqual(await Promise.all([legacy.frame(), plugin.frame()]), [idle, idle]);
  await setPolicy('inbox_only');
  await f.setUnread(true);
  assert.deepEqual(await Promise.all([legacy.frame(), plugin.frame()]), [idle, null]);
  assert.equal(f.metrics.probes, 1);
  assert.equal(f.metrics.checks, 2, 'an inbox_only probe must not issue another transaction');
  const [native, restricted] = await Promise.all([
    f.connect('native', undefined, '', true), f.connect('grant', f.restricted.token, '/api', true),
  ]);
  assert.deepEqual(await Promise.all([native.frame(), restricted.frame()]), [null, null]);
  assert.equal(f.metrics.writes.get('legacy'), 2);
  await setPolicy('confirm_write');
  const rejoined = await f.connect('rejoined', undefined, '', true);
  assert.deepEqual(await Promise.all([legacy.frame(), rejoined.frame()]), [unread, unread]);
  legacy.close();
  rejoined.close();
});

test('last disconnect during a positive native probe skips the now unused ACL transaction', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  await f.setUnread(false);
  const client = await f.connect('direct');
  assert.equal(await client.frame(), idle);
  const captured = Promise.withResolvers(), release = Promise.withResolvers(), closed = Promise.withResolvers();
  f.metrics.closed = id => { if (id === 'direct') closed.resolve(); };
  f.metrics.afterProbe = () => { captured.resolve(); return release.promise; };
  await f.setUnread(true);
  try {
    await captured.promise;
    client.close();
    await closed.promise;
  } finally {
    release.resolve();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.metrics.probes, 1);
  assert.equal(f.metrics.checks, 1, 'only the initial check should need a transaction');
});

test('idle native streams use one statement each, stop on parent revocation and recheck real messages', { timeout: 28_000 }, async t => {
  const f = await fixture(t);
  await f.setUnread(false);
  const deviceKey = randomBytes(32).toString('hex');
  await f.db.insert(schema.devices).values({ principal_id: f.user.id, device_name: 'CLI',
    credential_hash: hashToken(deviceKey), created_at: new Date().toISOString() });
  const session = await deriveAgentSession(f.db, deviceKey, { handle: '@stream' });
  const [direct, derived] = await Promise.all([f.connect('direct'), f.connect('derived', session.session_token)]);
  const frames = () => Promise.all([direct.frame(), derived.frame()]);
  assert.deepEqual(await frames(), [idle, idle]);
  assert.equal(f.metrics.checks, 2, 'initial heartbeats run inside transactions');
  assert.deepEqual(f.metrics.reads, [2, 2], 'both initial heartbeats check ownership within the write');
  assert.equal(f.metrics.probes, 0);
  assert.deepEqual(await frames(), [idle, idle]);
  assert.equal(f.metrics.checks, 2, 'no extra transaction per idle credential');
  assert.equal(f.metrics.probes, 2);
  await f.db.update(schema.deviceSessions).set({ revoked_at: new Date().toISOString() })
    .where(eq(schema.deviceSessions.token_hash, hashToken(deviceKey)));
  assert.deepEqual(await frames(), [idle, null]);
  assert.equal(f.metrics.probes, 4);
  await f.setUnread(true);
  assert.equal(await direct.frame(), unread);
  assert.equal(f.metrics.checks, 3, 'a positive probe always enters the full permission check');
  assert.equal(f.metrics.probes, 5);
  await f.setUnread(false);
  await f.db.update(schema.registeredAgents).set({ inbound_token_hash: null })
    .where(eq(schema.registeredAgents.code, session.agent.agent_code));
  assert.equal(await direct.frame(), null);
  assert.equal(f.metrics.probes, 6);
});

test('new SSE subscribers across both routes get a fast fresh batch without waking existing clients', { timeout: 35_000 }, async t => {
  const f = await fixture(t);
  const first = await f.connect('first');
  assert.equal(await first.frame(), unread);
  assert.equal(f.metrics.checks, 1);
  await f.setUnread(false);
  // Concurrent requests can finish database authentication in different windows. Admit this batch together.
  const waiting = new Set(['slow', 'third', 'broken']), batch = Promise.withResolvers();
  f.metrics.admitted = id => {
    assert.ok(waiting.delete(id));
    if (!waiting.size) batch.resolve();
    return batch.promise;
  };
  const joinedAt = performance.now();
  const [slow, third, broken] = await Promise.all([f.connect('slow'), f.connect('third', undefined, '/api'), f.connect('broken')]);
  assert.deepEqual(await Promise.all([slow.frame(), third.frame(), broken.frame()]), [idle, idle, idle]);
  const latency = performance.now() - joinedAt;
  t.diagnostic('Last of three concurrent subscribers received a fresh frame in ' + latency.toFixed(1) + ' ms');
  assert.ok(latency < 1_500, 'new subscribers must not wait for the three-second periodic check');
  assert.equal(f.metrics.writes.get('first'), 1, 'new connections do not fan out duplicate wakeups to existing clients');
  assert.equal(f.metrics.reads.at(-1), 2, 'an idle inbound token needs only credential verification and an unread check');
  assert.equal(f.metrics.checks, 2, 'new subscribers must join one fresh check');
  f.metrics.stalled.add('slow');
  f.metrics.failed.add('broken');
  third.close();
  await f.setUnread(true);
  assert.equal(await first.frame(), unread);
  assert.equal(f.metrics.checks, 3);
  assert.equal(f.metrics.writes.get('slow'), 1, 'do not enqueue stale wakeups on a blocked socket');
  assert.equal(f.metrics.failed.size, 0);
  f.metrics.stalled.clear();
  assert.deepEqual(await Promise.all([first.frame(), slow.frame()]), [unread, unread]);
  assert.equal(f.metrics.checks, 4);
  first.close();
  slow.close();
  await delay(3_250);
  assert.equal(f.metrics.checks, 4);
});

test('a subscription arriving during a query never receives an earlier authorization snapshot', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const captured = Promise.withResolvers(), release = Promise.withResolvers(), joined = Promise.withResolvers();
  f.metrics.afterCheck = async () => {
    f.metrics.afterCheck = undefined;
    captured.resolve();
    await release.promise;
  };
  const opening = f.connect('first');
  await captured.promise;
  await f.setUnread(false);
  f.metrics.admitted = id => { if (id === 'later') joined.resolve(); };
  const following = f.connect('later');
  await joined.promise;
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const [first, later] = await Promise.all([opening, following]);
  assert.deepEqual(await Promise.all([first.frame(), later.frame()]), [unread, idle]);
  assert.equal(f.metrics.checks, 2);
  first.close();
  later.close();
});

test('different credentials for the same Agent never share permissions or revoke each other', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const [writer, reader] = await Promise.all([f.connect('writer'), f.connect('reader', f.restricted.token)]);
  assert.deepEqual(await Promise.all([writer.frame(), reader.frame()]), [unread, idle]);
  assert.equal(f.metrics.checks, 2);
  await f.db.update(schema.remoteMcpGrants).set({ revoked_at: new Date() }).where(eq(schema.remoteMcpGrants.id, f.restricted.grantId));
  assert.deepEqual(await Promise.all([writer.frame(), reader.frame()]), [unread, null]);
  assert.equal(f.metrics.checks, 4);
  const [task] = await f.db.select().from(schema.a2aTasks);
  assert.equal(task.unread_by_target, true);
  assert.equal(task.inbox_cursor_id, 0n);
  writer.close();
});

test('a failed SSE check terminates only its own subscribers and a reconnect starts a fresh check', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.connect('a'), f.connect('b', f.restricted.token)]);
  assert.deepEqual(await Promise.all([a.frame(), b.frame()]), [unread, idle]);
  f.metrics.beforeCheck = () => {
    f.metrics.beforeCheck = undefined;
    throw new Error('fixture transaction interrupted');
  };
  const [left, right] = await Promise.all([a.frame(), b.frame()]);
  assert.ok((left === null && right === idle) || (left === unread && right === null));
  const reconnect = await f.connect('new', left === null ? undefined : f.restricted.token);
  assert.equal(await reconnect.frame(), left === null ? unread : idle);
  reconnect.close();
  a.close();
  b.close();
});

test('shutdown also releases a subscriber waiting on its initial SSE query', { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers(), joined = Promise.withResolvers();
  f.metrics.beforeCheck = () => { started.resolve(); return release.promise; };
  const opening = f.connect('waiting').then(stream => stream.close(), error => error.code);
  await started.promise;
  f.metrics.admitted = id => { if (id === 'queued') joined.resolve(); };
  const queued = f.connect('queued').then(stream => stream.close(), error => error.code);
  await joined.promise;
  await new Promise(resolve => setImmediate(resolve));
  try {
    const closed = await Promise.race([f.app.close().then(() => true), delay(1_000, false, { ref: false })]);
    assert.equal(closed, true, 'shutdown releases both in-flight and queued subscribers before the blocked query returns');
  } finally {
    release.resolve();
    await Promise.all([opening, queued]);
  }
  assert.equal(f.metrics.checks, 1);
});
